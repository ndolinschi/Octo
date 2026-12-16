package remoteaccess

import (
	"net/url"
	"strings"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

// LANStatus is the local Wi-Fi / LAN listener status inside Status.
type LANStatus struct {
	State string       `json:"state"`
	URLs  []string     `json:"urls"`
	Port  int          `json:"port,omitempty"`
	MDNS  bool         `json:"mdns"`
	Error *ProblemView `json:"error,omitempty"`
}

// Status is GET /v1/remote: everything Settings → Remote access shows. Local only (never sent to a device).
type Status struct {
	HostID    string `json:"host_id,omitempty"`
	HostName  string `json:"host_name,omitempty"`
	State     string `json:"state"`
	URL       string `json:"url,omitempty"`
	Connected bool   `json:"connected"`
	// Error is set in state "error" (cloudflared_missing, tunnel_failed).
	Error *ProblemView `json:"error,omitempty"`
	// Listen is the tunnel listener's loopback address while it is open (for scripts and tests).
	Listen       string       `json:"listen,omitempty"`
	LAN          LANStatus    `json:"lan"`
	Cloudflared  Cloudflared  `json:"cloudflared"`
	Pairing      *PairingView `json:"pairing,omitempty"`
	Devices      []DeviceView `json:"devices"`
	Online       int          `json:"online"`
	Pending      int          `json:"pending"`
	Acknowledged bool         `json:"acknowledged"`
	Permissions  []string     `json:"permissions"`
	IdleOffHours float64      `json:"idle_off_hours"`
	WebApp       bool         `json:"web_app"`
}

// ProblemView is an error with its stable code.
type ProblemView struct {
	Code string `json:"code"`
	usererr.Info
}

// PairingView is the open pairing code. Link is the URL to put in the browser QR code (the code rides in the fragment,
// which browsers never send to a server); URI is the native octo:// deep-link payload for the iPad/iOS app.
type PairingView struct {
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expires_at"`
	Link      string    `json:"link"`
	LANLink   string    `json:"lan_link,omitempty"`
	URI       string    `json:"uri,omitempty"`
}

func buildPairingURI(code, hostID, hostName, lanURL, tunnelURL string) string {
	q := url.Values{}
	q.Set("code", FormatCode(code))
	if hostID != "" {
		q.Set("id", hostID)
	}
	if hostName != "" {
		q.Set("name", hostName)
	}
	if lanURL != "" {
		q.Set("lan", lanURL)
	}
	if tunnelURL != "" {
		q.Set("tunnel", tunnelURL)
	}
	return "octo://pair?" + strings.ReplaceAll(q.Encode(), "+", "%20")
}

// Status reports the current state.
func (m *Manager) Status() Status {
	m.mu.Lock()
	s := Status{
		HostID:      m.devices.HostID(),
		HostName:    m.o.HostName,
		State:       m.state,
		URL:         m.url,
		Connected:   m.connected,
		Cloudflared: m.cf,
		LAN: LANStatus{
			State: m.lanState,
			URLs:  append([]string{}, m.lanURLs...),
			Port:  m.lanPort,
			MDNS:  m.lanMDNS,
		},
	}
	if m.problem != nil {
		s.Error = &ProblemView{Code: m.problem.Code, Info: *m.problem.Info()}
	}
	if m.lanProblem != nil {
		s.LAN.Error = &ProblemView{Code: m.lanProblem.Code, Info: *m.lanProblem.Info()}
	}
	if m.ln != nil {
		s.Listen = m.ln.Addr().String()
	}
	m.mu.Unlock()
	if s.LAN.URLs == nil {
		s.LAN.URLs = []string{}
	}

	primaryLAN := ""
	if len(s.LAN.URLs) > 0 {
		primaryLAN = s.LAN.URLs[0]
	}
	if code, exp := m.pair.Code(); code != "" && (s.URL != "" || primaryLAN != "") {
		linkBase := s.URL
		if linkBase == "" {
			linkBase = primaryLAN
		}
		pv := &PairingView{
			Code:      FormatCode(code),
			ExpiresAt: exp.UTC(),
			Link:      linkBase + "/#pair=" + code,
			URI:       buildPairingURI(code, s.HostID, s.HostName, primaryLAN, s.URL),
		}
		if primaryLAN != "" {
			pv.LANLink = primaryLAN + "/#pair=" + code
		}
		s.Pairing = pv
	}
	s.Devices = m.devices.List(OnlineWindow)
	for _, d := range s.Devices {
		if d.Online {
			s.Online++
		}
		if d.Status == StatusPending {
			s.Pending++
		}
	}
	s.Acknowledged = m.devices.Acknowledged()
	s.Permissions = m.o.Allow.List()
	if m.o.IdleOff > 0 {
		s.IdleOffHours = m.o.IdleOff.Hours()
	}
	s.WebApp = m.o.WebDir != "" || m.o.WebProxy != ""
	return s
}

// FormatCode shows a code as two groups of four (ABCD-EFGH).
func FormatCode(c string) string {
	if len(c) != CodeLength {
		return c
	}
	return c[:4] + "-" + c[4:]
}
