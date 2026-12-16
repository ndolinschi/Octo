package remoteaccess

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"sync"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/childenv"
)

// Advertiser registers the _octo._tcp Bonjour/mDNS service for the LAN listener.
// stop terminates advertisement cleanly; ok indicates whether mDNS registration is active.
type Advertiser func(ctx context.Context, name string, port int, hostID string) (stop func(), ok bool)

func defaultAdvertise(ctx context.Context, name string, port int, hostID string) (func(), bool) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		bin := "/usr/bin/dns-sd"
		if _, err := os.Stat(bin); err != nil {
			var lerr error
			bin, lerr = exec.LookPath("dns-sd")
			if lerr != nil {
				return func() {}, false
			}
		}
		cmd = exec.Command(bin, "-R", name, "_octo._tcp", "local", strconv.Itoa(port), "v=1", "id="+hostID)
	case "linux":
		bin, err := exec.LookPath("avahi-publish-service")
		if err != nil {
			return func() {}, false
		}
		cmd = exec.Command(bin, name, "_octo._tcp", strconv.Itoa(port), "v=1", "id="+hostID)
	default:
		return func() {}, false
	}

	cmd.Env = childenv.Scrub(os.Environ())
	setProcessGroup(cmd)
	if err := cmd.Start(); err != nil {
		slog.Debug("remote lan: mdns advertise start failed", "err", err)
		return func() {}, false
	}

	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()

	var once sync.Once
	stop := func() {
		once.Do(func() {
			stopProcess(cmd, exited, 2*time.Second)
		})
	}
	go func() {
		<-ctx.Done()
		stop()
	}()
	return stop, true
}
