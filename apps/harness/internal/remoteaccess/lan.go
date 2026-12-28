package remoteaccess

import (
	"fmt"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
)

// Transport identifies how a remote request arrived at the harness.
type Transport string

const (
	// TransportTunnel is a request arriving via the loopback listener behind cloudflared.
	TransportTunnel Transport = "tunnel"
	// TransportLAN is a request arriving directly on the opt-in LAN/Wi-Fi listener.
	TransportLAN Transport = "lan"
)

// CheckLANAddr validates HARNESS_REMOTE_LAN_ADDR (host:port, where host may be empty for wildcard, e.g. ":0" or "0.0.0.0:8795").
func CheckLANAddr(addr string) error {
	_, port, err := net.SplitHostPort(addr)
	if err == nil && port != "" {
		if n, perr := strconv.Atoi(port); perr == nil && n >= 0 && n <= 65535 {
			return nil
		}
	}
	return fmt.Errorf("%s must be a valid host:port listen address such as :0 or 0.0.0.0:8795 (got %q)", EnvLANAddr, addr)
}

func isCGNAT(ip net.IP) bool {
	v4 := ip.To4()
	return v4 != nil && v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127
}

// isPrivateOrLocalPeer reports whether remoteAddr is a loopback, private LAN (RFC1918/ULA), link-local, or Tailscale/CGNAT peer.
func isPrivateOrLocalPeer(remoteAddr string) bool {
	host := remoteAddr
	if h, _, err := net.SplitHostPort(remoteAddr); err == nil {
		host = h
	}
	if i := strings.IndexByte(host, '%'); i >= 0 {
		host = host[:i]
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	return ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() || isCGNAT(ip)
}

func defaultHostName() string {
	h, err := os.Hostname()
	if err != nil || strings.TrimSpace(h) == "" {
		return "Octo Laptop"
	}
	h = strings.TrimSpace(h)
	h = strings.TrimSuffix(h, ".local")
	if h == "" {
		return "Octo Laptop"
	}
	return h
}

func mdnsHostLabel(hostName string) string {
	h, err := os.Hostname()
	if err == nil && strings.TrimSpace(h) != "" {
		h = strings.TrimSpace(h)
		h = strings.TrimSuffix(h, ".local")
		if h != "" && !strings.ContainsAny(h, " /\\") {
			return h
		}
	}
	clean := strings.TrimSpace(strings.TrimSuffix(hostName, ".local"))
	if clean != "" && !strings.ContainsAny(clean, " /\\") {
		return clean
	}
	return ""
}

// DiscoverLANURLs returns reachable http:// URLs for a bound LAN listener, sorting RFC1918 LAN IPs first,
// then Tailscale/CGNAT IPs, then optional mDNS .local hostname. Falls back to loopback when no interface IP exists.
func DiscoverLANURLs(lnAddr net.Addr, mdnsHost string) []string {
	tcp, ok := lnAddr.(*net.TCPAddr)
	if !ok || tcp.Port <= 0 {
		return nil
	}
	portStr := strconv.Itoa(tcp.Port)
	addLocal := func(urls []string) []string {
		if mdnsHost != "" {
			urls = append(urls, "http://"+net.JoinHostPort(mdnsHost+".local", portStr))
		}
		return dedupeStrings(urls)
	}

	if tcp.IP != nil && !tcp.IP.IsUnspecified() {
		urls := []string{"http://" + net.JoinHostPort(tcp.IP.String(), portStr)}
		if !tcp.IP.IsLoopback() {
			urls = addLocal(urls)
		}
		return urls
	}

	var rfc1918, cgnat []string
	ifaces, err := net.Interfaces()
	if err == nil {
		for _, iface := range ifaces {
			if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
				continue
			}
			addrs, aerr := iface.Addrs()
			if aerr != nil {
				continue
			}
			for _, a := range addrs {
				ipNet, ok := a.(*net.IPNet)
				if !ok || ipNet.IP == nil {
					continue
				}
				v4 := ipNet.IP.To4()
				if v4 == nil || v4.IsLoopback() || v4.IsLinkLocalUnicast() {
					continue
				}
				u := "http://" + net.JoinHostPort(v4.String(), portStr)
				switch {
				case v4.IsPrivate():
					rfc1918 = append(rfc1918, u)
				case isCGNAT(v4):
					cgnat = append(cgnat, u)
				}
			}
		}
	}
	sort.Strings(rfc1918)
	sort.Strings(cgnat)
	urls := append(rfc1918, cgnat...)
	urls = addLocal(urls)
	if len(urls) == 0 {
		urls = append(urls, "http://"+net.JoinHostPort("127.0.0.1", portStr))
	}
	return dedupeStrings(urls)
}

func dedupeStrings(in []string) []string {
	seen := make(map[string]bool, len(in))
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s == "" || seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	return out
}
