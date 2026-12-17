package broker

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type Endpoint struct {
	Host   string `json:"host"`
	Port   int    `json:"port"`
	Path   string `json:"path"`
	Server string `json:"server"`
	Broker string `json:"broker"`
	Build  int    `json:"build"`
}

var builtinServers = map[string]string{
	"FundedNext-Server":   "webterminal.fundednext.com",
	"FundedNext-Server 2": "fn2mt5.fundednext.com",
	"FundedNext-Server 3": "competition2.fundednext.com",
	"FundedNext-Server3":  "competition2.fundednext.com",
	"FeneFX-Server":       "terminal.fenefx.com",
	"Exness-MT5Real34":    "mt5real34.exwebterm.com",
}

var terminalParamsPattern = regexp.MustCompile(`(?s)__terminal_params\s*=\s*(\{.*?\})\s*;?\s*</script>`)

func normalizeServer(server string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(server) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func splitAddress(address string) (string, int, error) {
	host := strings.TrimSpace(address)
	port := 443
	if index := strings.LastIndex(host, ":"); index > 0 {
		parsed, err := strconv.Atoi(host[index+1:])
		if err != nil || parsed < 1 || parsed > 65535 {
			return "", 0, fmt.Errorf("invalid MT5 address: %s", address)
		}
		host = host[:index]
		port = parsed
	}
	if host == "" || strings.ContainsAny(host, "/@ ") {
		return "", 0, fmt.Errorf("invalid MT5 host: %s", address)
	}
	return strings.ToLower(host), port, nil
}

func discoveryClients() []*http.Client {
	redirect := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	// When a proxy is configured, discovery must use it and only it:
	// fetching the terminal page from the VM's rotating direct egress
	// while the WSS runs through the stable tunnel would show the
	// broker two different IPs for one session. The direct fallback
	// below exists only for the no-proxy configuration.
	if raw := os.Getenv("MT_USE_PROXY"); raw != "" {
		if parsed, err := url.Parse(raw); err == nil {
			return []*http.Client{{
				Timeout:       10 * time.Second,
				CheckRedirect: redirect,
				Transport: &http.Transport{
					Proxy:                 http.ProxyURL(parsed),
					TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
					ForceAttemptHTTP2:     false,
					TLSHandshakeTimeout:   10 * time.Second,
					ResponseHeaderTimeout: 10 * time.Second,
				},
			}}
		}
	}
	// Some broker hosts intermittently close the environment proxy tunnel
	// (EOF on /terminal) while the same TLS-verified host answers directly.
	// Try the configured proxy first, then a direct HTTP/1.1 connection.
	return []*http.Client{
		{Timeout: 10 * time.Second, CheckRedirect: redirect},
		{
			Timeout:       10 * time.Second,
			CheckRedirect: redirect,
			Transport: &http.Transport{
				Proxy: nil,
				DialContext: (&net.Dialer{
					Timeout:   10 * time.Second,
					KeepAlive: 30 * time.Second,
				}).DialContext,
				TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
				ForceAttemptHTTP2:   false,
				TLSHandshakeTimeout: 10 * time.Second,
			},
		},
	}
}

func fetchTerminalPage(ctx context.Context, url string, clients []*http.Client) (*http.Response, error) {
	// The egress proxy intermittently drops the tunnel (EOF / TLS wrong
	// version) for some broker hosts while a retry seconds later succeeds.
	// Discovery happens before any login, so bounded retries here cannot
	// churn the broker session; they only avoid a dead daemon start.
	var lastErr error
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt) * 700 * time.Millisecond):
			}
		}
		for _, client := range clients {
			request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
			if err != nil {
				return nil, err
			}
			browserPageHeaders(request.Header)
			response, err := client.Do(request)
			if err == nil {
				return response, nil
			}
			lastErr = err
		}
	}
	return nil, lastErr
}

var assetPattern = regexp.MustCompile(`(?i)<(?:script|link)[^>]+(?:src|href)=["']([^"']+)["']`)

func fetchPageAssets(ctx context.Context, page []byte, pageURL string) {
	base, err := url.Parse(pageURL)
	if err != nil {
		return
	}
	clients := discoveryClients()
	count := 0
	for _, match := range assetPattern.FindAllSubmatch(page, -1) {
		if count >= 8 {
			break
		}
		href := string(match[1])
		lower := strings.ToLower(href)
		if !strings.Contains(lower, ".js") && !strings.Contains(lower, ".css") && !strings.Contains(lower, ".wasm") {
			continue
		}
		assetURL, err := base.Parse(href)
		if err != nil {
			continue
		}
		count++
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, assetURL.String(), nil)
		if err != nil {
			continue
		}
		browserPageHeaders(request.Header)
		request.Header.Set("Accept", "*/*")
		request.Header.Set("Referer", pageURL)
		request.Header.Set("Sec-Fetch-Dest", "script")
		request.Header.Set("Sec-Fetch-Mode", "no-cors")
		request.Header.Set("Sec-Fetch-Site", "same-origin")
		request.Header.Del("Sec-Fetch-User")
		request.Header.Del("Upgrade-Insecure-Requests")
		for _, client := range clients {
			response, err := client.Do(request)
			if err == nil {
				_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 4*1024*1024))
				response.Body.Close()
				break
			}
		}
	}
}

func inspectEndpoint(ctx context.Context, host string, port int, path string) ([]Endpoint, error) {
	if path == "" {
		path = "/terminal"
	}
	response, err := fetchTerminalPage(ctx, fmt.Sprintf("https://%s:%d%s", host, port, path), discoveryClients())
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("MT5 host verification failed for %s:%d: HTTP %d", host, port, response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 2*1024*1024))
	if err != nil {
		return nil, err
	}
	match := terminalParamsPattern.FindSubmatch(body)
	if match == nil {
		return nil, fmt.Errorf("host %s:%d did not announce an MT5 terminal", host, port)
	}
	var params struct {
		Build  int `json:"build"`
		Broker struct {
			Name string `json:"name"`
		} `json:"broker"`
		Servers []struct {
			Server string `json:"server"`
		} `json:"servers"`
	}
	if err := json.Unmarshal(match[1], &params); err != nil {
		return nil, err
	}
	// A browser loads the terminal page's JS/CSS assets before it
	// opens the WSS. Mirror that subresource traffic (best-effort,
	// same egress) so the page-load → WSS sequence matches a real
	// terminal visit instead of a bare socket upgrade.
	fetchPageAssets(ctx, body, fmt.Sprintf("https://%s:%d%s", host, port, path))
	var endpoints []Endpoint
	for _, server := range params.Servers {
		if server.Server != "" {
			endpoints = append(endpoints, Endpoint{Host: host, Port: port, Path: path, Server: server.Server, Broker: params.Broker.Name, Build: params.Build})
		}
	}
	return endpoints, nil
}

func ResolveEndpoint(ctx context.Context) (Endpoint, error) {
	return resolveEndpoint(ctx, "")
}

// resolveEndpoint prefers preferredHost (the host that minted the
// persisted token) over the builtin registry address when no explicit
// MT5_HOST/MT5_ENDPOINT is configured: resuming on a different
// announced host risks a token rejection and a forced password login.
func resolveEndpoint(ctx context.Context, preferredHost string) (Endpoint, error) {
	wanted := os.Getenv("MT5_SERVER")
	if raw := os.Getenv("MT5_ENDPOINT"); raw != "" {
		parsed, err := url.Parse(raw)
		if err != nil || parsed.Scheme != "wss" || parsed.User != nil {
			return Endpoint{}, fmt.Errorf("MT5_ENDPOINT must be wss:// without embedded credentials")
		}
		port := 443
		if parsed.Port() != "" {
			port, _ = strconv.Atoi(parsed.Port())
		}
		path := parsed.Path
		if path == "" {
			path = "/terminal"
		}
		announced, err := inspectEndpoint(ctx, parsed.Hostname(), port, path)
		if err != nil {
			return Endpoint{}, err
		}
		for _, endpoint := range announced {
			if wanted == "" || normalizeServer(endpoint.Server) == normalizeServer(wanted) {
				return endpoint, nil
			}
		}
		return Endpoint{}, fmt.Errorf("host does not announce server %s", wanted)
	}
	if hostValue := os.Getenv("MT5_HOST"); hostValue != "" {
		host, port, err := splitAddress(hostValue)
		if err != nil {
			return Endpoint{}, err
		}
		announced, err := inspectEndpoint(ctx, host, port, "/terminal")
		if err != nil {
			return Endpoint{}, err
		}
		for _, endpoint := range announced {
			if wanted == "" || normalizeServer(endpoint.Server) == normalizeServer(wanted) {
				return endpoint, nil
			}
		}
		return Endpoint{}, fmt.Errorf("host does not announce server %s", wanted)
	}
	address, ok := builtinServers[wanted]
	if preferredHost != "" {
		address, ok = preferredHost, true
	}
	if !ok {
		return Endpoint{}, fmt.Errorf("MT5_SERVER is required or unknown; set MT5_HOST/MT5_ENDPOINT")
	}
	host, port, _ := splitAddress(address)
	announced, err := inspectEndpoint(ctx, host, port, "/terminal")
	if err != nil {
		return Endpoint{}, err
	}
	for _, endpoint := range announced {
		if normalizeServer(endpoint.Server) == normalizeServer(wanted) {
			return endpoint, nil
		}
	}
	return Endpoint{}, fmt.Errorf("verified endpoint not found for server %s", wanted)
}
