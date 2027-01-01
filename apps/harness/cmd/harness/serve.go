package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/ndolinschi/Octo/apps/harness/internal/accounts"
	"github.com/ndolinschi/Octo/apps/harness/internal/acptrace"
	"github.com/ndolinschi/Octo/apps/harness/internal/agentlogin"
	"github.com/ndolinschi/Octo/apps/harness/internal/anthropicclient"
	"github.com/ndolinschi/Octo/apps/harness/internal/apitoken"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots"
	"github.com/ndolinschi/Octo/apps/harness/internal/bots/computer"
	"github.com/ndolinschi/Octo/apps/harness/internal/bridge"
	"github.com/ndolinschi/Octo/apps/harness/internal/browserproxy"
	"github.com/ndolinschi/Octo/apps/harness/internal/childenv"
	"github.com/ndolinschi/Octo/apps/harness/internal/codehost"
	"github.com/ndolinschi/Octo/apps/harness/internal/commands"
	"github.com/ndolinschi/Octo/apps/harness/internal/config"
	"github.com/ndolinschi/Octo/apps/harness/internal/datalock"
	"github.com/ndolinschi/Octo/apps/harness/internal/diag"
	"github.com/ndolinschi/Octo/apps/harness/internal/eventbus"
	"github.com/ndolinschi/Octo/apps/harness/internal/events"
	"github.com/ndolinschi/Octo/apps/harness/internal/evidence"
	"github.com/ndolinschi/Octo/apps/harness/internal/extensions"
	"github.com/ndolinschi/Octo/apps/harness/internal/features"
	"github.com/ndolinschi/Octo/apps/harness/internal/limits"
	"github.com/ndolinschi/Octo/apps/harness/internal/lsp"
	"github.com/ndolinschi/Octo/apps/harness/internal/middleware"
	"github.com/ndolinschi/Octo/apps/harness/internal/modes"
	"github.com/ndolinschi/Octo/apps/harness/internal/orchestrator"
	"github.com/ndolinschi/Octo/apps/harness/internal/prices"
	"github.com/ndolinschi/Octo/apps/harness/internal/proctree"
	"github.com/ndolinschi/Octo/apps/harness/internal/project"
	"github.com/ndolinschi/Octo/apps/harness/internal/projectstore"
	"github.com/ndolinschi/Octo/apps/harness/internal/providers"
	"github.com/ndolinschi/Octo/apps/harness/internal/remoteaccess"
	"github.com/ndolinschi/Octo/apps/harness/internal/review"
	"github.com/ndolinschi/Octo/apps/harness/internal/router"
	"github.com/ndolinschi/Octo/apps/harness/internal/settings"
	"github.com/ndolinschi/Octo/apps/harness/internal/terminal"
	"github.com/ndolinschi/Octo/apps/harness/internal/toolguard"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/local"
	"github.com/ndolinschi/Octo/apps/harness/internal/tools/remote"
	"github.com/ndolinschi/Octo/apps/harness/internal/usererr"
)

func cmdServe(args []string) error {
	cfg, addr, err := serveConfig(args)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if cfg.ExitOnStdinClose {
		go watchStdin(os.Stdin, stop)
	}
	return serve(ctx, cfg, addr)
}

// watchStdin reads r until it ends (EOF or error: the parent is gone) and then
// calls stop, which takes the same graceful path as SIGTERM. Whatever is read
// is discarded.
func watchStdin(r io.Reader, stop func()) {
	_, _ = io.Copy(io.Discard, r)
	slog.Info("standard input closed; shutting down")
	stop()
}

// serveConfig parses the serve flags and builds the configuration: the
// process environment on top of {data-dir}/harness.env, flags on top of both.
func serveConfig(args []string) (config.Config, string, error) {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	addr := fs.String("addr", config.DefaultAddr, "Listen address")
	dataDir := fs.String("data-dir", "", "Harness data directory (settings file: harness.env inside it)")
	baseURL := fs.String("base-url", "", "Anthropic Messages API base URL")
	octoKey := fs.String("octo-key", "", "Octo x-octo-key (or HARNESS_OCTO_KEY)")
	maxTurns := fs.Int("max-turns", 0, "Max loop iterations per agent (0 = config default)")
	promptCaching := fs.Bool("prompt-caching", true, "Send cache_control breakpoints (or HARNESS_PROMPT_CACHING, default true); disable for gateways that reject them")
	noBuiltin := fs.Bool("no-builtin-plugins", false, "Do not load the plugins embedded in the binary (or HARNESS_NO_BUILTIN_PLUGINS=1)")
	exitOnStdin := fs.Bool("exit-on-stdin-close", false, "Shut down gracefully when standard input reaches EOF (or HARNESS_EXIT_ON_STDIN_CLOSE=1); for a parent that may die without stopping us")
	remoteWebDir := fs.String("remote-web-dir", "", "Built mobile web app served to paired devices (or HARNESS_REMOTE_WEB_DIR)")
	noAPIToken := fs.Bool("no-api-token", false, "Do not require the API token on /v1 routes (or HARNESS_NO_API_TOKEN=1); for tests and scripts that have not been updated")
	var remoteBases multiFlag
	fs.Var(&remoteBases, "remote", "Remote tool server base URL (repeatable; sub-agents only)")
	var pluginDirs multiFlag
	fs.Var(&pluginDirs, "plugins-dir", "Extra plugins directory (repeatable; also HARNESS_PLUGINS_DIR); a plugin dir or a dir of plugin dirs")
	if err := fs.Parse(args); err != nil {
		return config.Config{}, "", err
	}
	set := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { set[f.Name] = true })

	// The settings file fills only variables the process environment lacks,
	// so it is read before the environment becomes a Config.
	fromFile := config.LoadEnvFile(config.ResolveDataDir(*dataDir))
	// The operator allow-list of child processes was read before the file was.
	childenv.SetAllow(os.Getenv(childenv.AllowEnvVar))
	cfg, err := config.Load()
	if err != nil {
		return config.Config{}, "", err
	}
	if *dataDir != "" {
		cfg.DataDir = *dataDir
	}
	if *baseURL != "" {
		cfg.BaseURL = *baseURL
	}
	if *octoKey != "" {
		cfg.OctoKey = *octoKey
	}
	if *maxTurns > 0 {
		cfg.MaxTurns = *maxTurns
	}
	if set["prompt-caching"] {
		cfg.PromptCaching = *promptCaching
	}
	if *noBuiltin {
		cfg.NoBuiltinPlugins = true
	}
	if *exitOnStdin || os.Getenv("HARNESS_EXIT_ON_STDIN_CLOSE") == "1" {
		cfg.ExitOnStdinClose = true
	}
	if *noAPIToken {
		cfg.NoAPIToken = true
	}
	if *remoteWebDir != "" {
		// Read by setupRemote like the variable it stands for.
		if err := os.Setenv(remoteaccess.EnvWebDir, *remoteWebDir); err != nil {
			return config.Config{}, "", err
		}
	}
	if len(remoteBases) > 0 {
		cfg.RemoteBases = remoteBases
	}
	cfg.PluginDirs = append(cfg.PluginDirs, pluginDirs...)
	cfg.EnvFromFile = fromFile
	return cfg, *addr, nil
}

// logRing keeps the last log lines for diagnostics; main installs it.
var logRing = diag.NewLogRing(diag.LogLines)

func init() {
	base := diag.LegacyHandler(log.New(log.Writer(), log.Prefix(), log.Flags()))
	slog.SetDefault(slog.New(logRing.Wrap(base)))
}

// providersWatchEvery is how often the provider picture is re-read for what no
// hook reports (the router answering, or going away).
const providersWatchEvery = 15 * time.Second

// modelDiscovery configures model discovery of ACP agents (see providers.Discovery);
// HARNESS_MODEL_DISCOVERY=0 turns it off, and agents then show only the manifest's
// models, those they advertised in real sessions and the names typed by the user.
func modelDiscovery(orchRef *atomic.Pointer[orchestrator.Orchestrator]) *providers.Discovery {
	if v, ok := os.LookupEnv("HARNESS_MODEL_DISCOVERY"); ok && !traceOn(v) {
		return nil
	}
	return &providers.Discovery{
		InUse: func(id string) bool {
			o := orchRef.Load()
			return o != nil && o.AgentInUse(id)
		},
		Live: func(id string) ([]providers.ModelInfo, string, bool) {
			o := orchRef.Load()
			if o == nil {
				return nil, "", false
			}
			a, ok := o.AdvertisedModels(id)
			if !ok || len(a.Models) == 0 {
				return nil, "", false
			}
			infos := make([]providers.ModelInfo, len(a.Models))
			for i, m := range a.Models {
				infos[i] = providers.ModelInfo{ID: m.ID, Label: m.Label}
			}
			return infos, a.Current, true
		},
	}
}

func traceOn(v string) bool { b, err := strconv.ParseBool(v); return err == nil && b }

func serve(ctx context.Context, cfg config.Config, addr string) error {
	access, approvalTimeout, err := v7Env()
	if err != nil {
		return err
	}
	// One service per data folder: the lock comes before the store is opened, migrated or recovered, so a second
	// `harness serve` on a folder in use stops here instead of rewriting the running instance's turns.
	lock, err := datalock.Acquire(cfg.DataDir)
	if err != nil {
		if errors.Is(err, datalock.ErrInUse) {
			u := usererr.DataDirInUse(cfg.DataDir, err.Error()).Caused(err)
			return fmt.Errorf("%w %s (%s)", u, u.Hint, cfg.DataDir)
		}
		if errors.Is(err, fs.ErrPermission) || errors.Is(err, syscall.EROFS) {
			u := usererr.DataDirUnwritable(cfg.DataDir, err.Error()).Caused(err)
			return fmt.Errorf("%w %s (%s)", u, u.Hint, u.Details)
		}
		return err
	}
	defer func() {
		if err := lock.Release(); err != nil {
			slog.Error("release data folder lock", "err", err)
		}
	}()
	// Terminal shells and Processes runs a previous instance left running (it was killed) are stopped, matched by
	// pid and start time; this one records its own in the same file.
	children := proctree.OpenLedger(cfg.DataDir)
	children.Reap(proctree.DefaultGrace)
	store, err := projectstore.OpenWith(cfg.DataDir, projectstore.OpenOptions{DeferPerms: true})
	if err != nil {
		// The list of projects cannot be worked around: stop, naming the file and what to do; it is left untouched.
		if u := usererr.As(err); u != nil {
			return fmt.Errorf("%w %s (%s)", u, u.Hint, u.Details)
		}
		return err
	}
	defer func() {
		if err := store.Close(); err != nil {
			slog.Error("close store", "err", err)
		}
	}()
	// Cancelled before the store closes (defers run in reverse), so background work started below stops quietly.
	ctx, cancelStore := context.WithCancel(ctx)
	defer cancelStore()

	apiToken, err := setupAPIToken(cfg)
	if err != nil {
		return err
	}

	remoteReg := tools.NewRegistry()
	if err := remote.Register(ctx, remoteReg, cfg.RemoteBases, filepath.Join(cfg.DataDir, "cache")); err != nil {
		return err
	}

	pluginReg := loadPlugins(ctx, cfg, remoteReg)
	// The user's extra agent accounts (agent-accounts.json): each is listed and
	// started as an agent of its own, "<agent>@<account>".
	accountStore := accounts.Open(cfg.DataDir)
	pluginReg.SetAccounts(accountStore.List)
	pluginReg.SetDefaultLabels(accountStore.DefaultLabels)

	priceTable, err := prices.Load(filepath.Join(cfg.DataDir, prices.File))
	if err != nil {
		slog.Warn("ignoring price table; costs will be unknown", "err", err)
	}
	limitStore := limits.NewStore()
	// The Messages API key can change while the process runs (the settings
	// screen writes it), so everything that sends it reads it from here.
	keys := config.NewKeySource(cfg.APIKey)
	openCodeKeys := config.NewKeySource(cfg.OpenCodeAPIKey)
	openCodeBaseURLs := config.NewKeySource(cfg.OpenCodeBaseURL)
	openCodeSDKs := config.NewKeySource(cfg.OpenCodeSDK)
	builtin := func() (bool, string) {
		c := cfg
		c.APIKey = keys.Get()
		return c.BuiltinLoop()
	}
	octo := router.New(ctx, cfg.BaseURL, cfg.OctoKey, router.WithRouteTimeout(cfg.RouteTimeout), router.WithAPIKeyFunc(keys.Get))
	slog.Info("octo router", "detected", octo.Enabled(), "capabilities", octo.Capabilities())
	builtinOK, builtinReason := builtin()
	if !builtinOK {
		slog.Info("built-in agent loop unavailable; ACP agents still work", "reason", builtinReason)
	}

	acptrace.Configure(cfg.DataDir, traceOn(os.Getenv("HARNESS_ACP_TRACE")))
	hub := events.NewHub()
	bus := eventbus.New()
	defer bus.Close()
	blockedGuard := toolguard.New(toolguard.DefaultMaxBlocked)
	evLog, err := evidence.Open(evidence.Options{DataDir: cfg.DataDir})
	if err != nil {
		return fmt.Errorf("evidence log: %w", err)
	}
	evidence.SetGlobal(evLog)
	evidence.SetReadOnlyCheck(orchestrator.ReadOnlyCommand)
	evidence.BindConfineHooks()
	evidence.SetAppendFailureNotifier(func(err error) {
		slog.Warn("evidence append failed", "err", err)
	})
	pipe := middleware.NewPipeline(middleware.Options{})
	extMgr, err := extensions.NewManager(extensions.Options{
		DataDir:  cfg.DataDir,
		Bus:      bus,
		Pipeline: pipe,
		Children: children,
	})
	if err != nil {
		return fmt.Errorf("init extensions manager: %w", err)
	}
	modesStore, err := modes.OpenStore(cfg.DataDir)
	if err != nil {
		return fmt.Errorf("init modes store: %w", err)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutCancel()
		_ = extMgr.Shutdown(shutCtx)
	}()
	// svc exists only after the orchestrator; a probe result can arrive before that.
	var svcRef atomic.Pointer[project.Service]
	var orchRef atomic.Pointer[orchestrator.Orchestrator]
	provSvc := providers.New(providers.Options{
		Discovery: modelDiscovery(&orchRef),
		DataDir:   cfg.DataDir, Builtin: builtin, Router: octo, Agents: pluginReg.Agents, AgentsSnapshot: pluginReg.AgentsSnapshot, Recheck: pluginReg.Recheck, Fresh: pluginReg.Fresh,
		// Ollama, and the built-in loop on a local base URL, read ready only while their server answers.
		Reach: providers.HTTPReach, APIBaseURL: func() string { return cfg.BaseURL },
		OpenCode: func() providers.OpenCodeState {
			k := openCodeKeys.Get()
			return providers.OpenCodeState{
				Ready:   k != "",
				BaseURL: openCodeBaseURLs.Get(),
				SDK:     openCodeSDKs.Get(),
				APIKey:  k,
			}
		},
		Ollama: func() (string, string) {
			if o := orchRef.Load(); o != nil {
				return o.OllamaConfig()
			}
			return cfg.OllamaBaseURL, cfg.Models.SmallModel()
		},
		OllamaActive: func() bool {
			if s := svcRef.Load(); s != nil {
				return s.Defaults().Models.IsOllamaCompletion()
			}
			return cfg.CompletionMode == config.CompletionSmall || cfg.Models.IsOllamaCompletion()
		},
		Defaults: func() config.Models {
			if s := svcRef.Load(); s != nil {
				return s.Defaults().Models
			}
			return cfg.Models
		},
		Publish: func(n int) { hub.PublishAll(events.ProvidersUpdated, map[string]any{"connected": n}) },
	})
	featureStore := features.NewStore(os.LookupEnv)
	pluginReg.OnProbeChange(provSvc.Refresh)
	accountSvc := &accounts.Service{Store: accountStore, Agent: pluginReg.Agent, Recheck: provSvc.Recheck, Refresh: provSvc.Refresh,
		Provider: provSvc.Provider, Forget: pluginReg.Forget}
	pluginReg.StartProbes(ctx)
	notes := project.NewNotes(store, hub)
	orch := orchestrator.New(store, hub, notes, orchestrator.Options{
		Client:   anthropicclient.New(cfg.APIKey, cfg.BaseURL, cfg.OctoKey, anthropicclient.WithResponseObserver(limitStore.Observe), anthropicclient.WithKeyFunc(keys.Get)),
		MaxTurns: cfg.MaxTurns,
		Stream:   cfg.Stream,

		NoPromptCaching: !cfg.PromptCaching,
		Limits:          cfg.Limits,
		Remote:          remoteReg.All(),
		Agents:          pluginReg.AgentsSnapshot(),
		AgentSource:     provSvc.Agents,
		OnAgentLogin: func(id string, ok bool) {
			if pluginReg.SeenLogin(id, ok) {
				provSvc.Refresh()
			}
		},
		OnAgentLimit: func(id string, resetsAt *time.Time, reached bool) {
			if pluginReg.SeenLimit(id, resetsAt, reached) {
				provSvc.Refresh()
			}
		},
		Router:          octo,
		Prices:          priceTable,
		Windows:         cfg.ContextWindows,
		ACPIdle:         cfg.ACPIdle,
		MaxRunning:      cfg.MaxRunningSessions,
		ApprovalTimeout: approvalTimeout,
		MemoryDigest:    true,
		SessionTitle:    true,
		Features:        featureStore,
		EventBus:        bus,
		ToolGuard:       blockedGuard,
		Middleware:      pipe,
		Modes:           modesStore,
		PluginModes:     extMgr,
		PluginTools:     extMgr,
		CodeMode:        orchestrator.NewCodeModeFactory(),
		Children:        children,

		BuiltinUnavailable:   builtinReason,
		OllamaBaseURL:        cfg.OllamaBaseURL,
		SmallCompletionModel: cfg.Models.Small,
		CompletionMode:       cfg.CompletionMode,
		DefaultOrchestrator:  cfg.Models.Orchestrator,

		OpenCodeAPIKey:      cfg.OpenCodeAPIKey,
		OpenCodeBaseURL:     cfg.OpenCodeBaseURL,
		OpenCodeSDK:         cfg.OpenCodeSDK,
		OpenCodeKeyFunc:     openCodeKeys.Get,
		OpenCodeBaseURLFunc: openCodeBaseURLs.Get,
		OpenCodeSDKFunc:     openCodeSDKs.Get,
		ResponseObserver:    limitStore.Observe,
	})
	orchRef.Store(orch)
	store.SetActiveCheck(orch.Active)
	orch.OnAdvertisedModels(func(agentID string) {
		if a, ok := orch.AdvertisedModels(agentID); ok {
			infos := make([]providers.ModelInfo, len(a.Models))
			for i, m := range a.Models {
				infos[i] = providers.ModelInfo{ID: m.ID, Label: m.Label}
			}
			provSvc.RecordModels(agentID, infos, a.Current)
		}
	})
	svc := project.NewService(store, hub, orch, project.Defaults{Models: cfg.Models, MaxDepth: config.DefaultMaxDepth, Access: access},
		project.WithPrices(priceTable), project.WithRouter(octo), project.WithACPAgents(provSvc), project.WithProviders(provSvc), project.WithEventBus(bus))
	svc.SetDefaultCompletion(cfg.CompletionMode)
	svcRef.Store(svc)
	// A model setting that names an ACP agent must name a loaded, available one.
	// A settings file written earlier can name an agent that has since gone
	// away; the app must still start so the setting can be fixed in it.
	if err := svc.ValidateModels(&cfg.Models); err != nil {
		slog.Warn("default models ignored: falling back to the built-in models", "err", err)
		cfg.Models = config.BuiltinModels()
		svc.SetDefaultTiers(cfg.Models.Orchestrator, cfg.Models.Fast, cfg.Models.Balanced, cfg.Models.Deep)
		orch.SetDefaultOrchestrator(cfg.Models.Orchestrator)
	}
	if err := svc.Recover(ctx); err != nil {
		return fmt.Errorf("restart recovery: %w", err)
	}

	botsStore, err := bots.OpenStore(cfg.DataDir)
	if err != nil {
		return fmt.Errorf("open bots store: %w", err)
	}
	defer func() {
		if err := botsStore.Close(); err != nil {
			slog.Error("close bots store", "err", err)
		}
	}()
	botsComputer, err := computer.NewLocalWorkspaceBackend(cfg.DataDir, computer.WithActiveProcsFunc(func() int {
		return len(orch.WorkerProcesses(bots.HostProjectID))
	}))
	if err != nil {
		return fmt.Errorf("init bots computer: %w", err)
	}
	botsSvc, err := bots.NewService(bots.ServiceConfig{
		Store:        botsStore,
		Computer:     botsComputer,
		Projects:     svc,
		ProjectStore: store,
	})
	if err != nil {
		return fmt.Errorf("init bots service: %w", err)
	}
	orch.SetSessionExtension(botsSvc)
	if err := botsSvc.Start(ctx); err != nil {
		return fmt.Errorf("start bots service: %w", err)
	}
	defer botsSvc.Stop()

	lspMgr := lsp.NewManager(lsp.Options{})
	termMgr := terminal.NewManager(terminal.Options{Children: children})
	loginSvc := agentlogin.New(ctx, pluginReg, termMgr, agentlogin.Options{})
	// PR review (RV1): the `gh` adapter; worktrees of finished reviews are swept at start and every 6 hours.
	reviews := review.New(store, hub, review.Options{Host: codehost.NewGH()})
	go reviews.Run(ctx, 6*time.Hour)
	// Project commands (decision 68): started only by the user's own HTTP call, never by an agent.
	cmds := commands.New(store, hub, commands.Options{Children: children})
	cmds.Recover(ctx)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	if err := checkNoTokenBind(cfg.NoAPIToken, ln.Addr()); err != nil {
		_ = ln.Close()
		return err
	}
	if !isLoopbackAddr(ln.Addr()) {
		// Other computers can reach this address; every /v1 route still needs the API token.
		slog.Warn("listening on a non-loopback address: other computers on the network can reach the harness; "+
			"/v1 routes still require the API token", "addr", ln.Addr().String(), "token_required", !cfg.NoAPIToken)
	}
	listenPort, _ := strconv.Atoi(portOf(ln.Addr()))
	browserMgr := browserproxy.NewManager(browserproxy.Options{BlockedLoopbackPorts: proxyBlockedPorts(listenPort, cfg.BaseURL, cfg.OpenCodeBaseURL)})
	orch.SetBridgeURL("http://" + net.JoinHostPort(loopbackHost(ln.Addr()), portOf(ln.Addr())))
	settingsMgr := settings.New(settings.Options{
		DataDir: cfg.DataDir, FromFile: cfg.EnvFromFile, ValidateModels: svc.ValidateModels,
		Apply: settings.Applier{
			Models: func(o, f, b, d string) {
				svc.SetDefaultTiers(o, f, b, d)
				orch.SetDefaultOrchestrator(o)
			},
			Ollama: orch.SetOllama,
			CompletionMode: func(mode string) {
				svc.SetDefaultCompletion(mode)
				orch.SetCompletionMode(mode)
			},
			ChildEnvAllow: childenv.SetAllow,
			ACPTrace:      acptrace.SetEnabled,
			Features:      featureStore.Set,
			APIKey: func(key string) {
				keys.Set(key)
				_, why := builtin()
				orch.SetBuiltinUnavailable(why)
			},
			OpenCodeKey: func(key string) {
				openCodeKeys.Set(key)
				orch.SetOpenCode(key, openCodeBaseURLs.Get(), openCodeSDKs.Get())
			},
			OpenCode: func(baseURL, sdk string) {
				openCodeBaseURLs.Set(baseURL)
				openCodeSDKs.Set(sdk)
				orch.SetOpenCode(openCodeKeys.Get(), baseURL, sdk)
			},
		},
		Notify: func(ids []string) {
			hub.PublishAll(events.SettingsChanged, map[string]any{"ids": ids})
			provSvc.Refresh() // publishes providers.updated when a key or a default model changed what can run
		},
	})
	baseCtx, cancelRequests := context.WithCancel(context.Background())
	defer cancelRequests()
	files := project.NewFiles(store, hub)
	bridgeOpts := []bridge.Option{
		bridge.WithReviews(reviews), bridge.WithCommands(cmds), bridge.WithBrowserProxy(browserMgr), bridge.WithWorkerProcesses(orch),
		bridge.WithPlugins(pluginReg), bridge.WithAccounts(accountSvc), bridge.WithLSP(pluginReg, lspMgr), bridge.WithTerminals(termMgr), bridge.WithLimits(limitStore), bridge.WithRouter(octo), bridge.WithFeatures(featureStore),
		bridge.WithSettings(settingsMgr, isLoopbackAddr(ln.Addr())), bridge.WithBuiltinLoopFunc(builtin), bridge.WithProviders(provSvc), bridge.WithDefaultOrchestrator(orch.DefaultOrchestrator),
		bridge.WithBots(botsSvc),
		bridge.WithExtensionsManager(extMgr), bridge.WithModesStore(modesStore), bridge.WithEventBus(bus), bridge.WithToolGuard(blockedGuard), bridge.WithEvidenceLog(evLog), bridge.WithMiddlewarePipeline(pipe),
		bridge.WithDiagnostics(func() any {
			ok, why := builtin()
			c := cfg
			c.APIKey = keys.Get() // the key the settings screen may have changed, for the model probe
			return diagnostics(c, pluginReg, octo, ok, why, logRing, nil)
		}),
	}
	bridgeOpts = append(bridgeOpts, bridge.WithAgentLogins(loginSvc))
	// Remote access (spec 2026-11-14-remote-access-mobile-design.md): off at every start; its control routes live
	// on this bridge behind the local token, its own listener opens only when the owner turns it on.
	remote, err := setupRemote(ctx, cfg, svc, notes, files, hub, bridgeOpts, browserMgr.AddBlockedPort)
	if err != nil {
		return err
	}
	defer remote.Close()
	srv := &http.Server{
		Handler: bridge.New(svc, notes, files, append(bridgeOpts,
			bridge.WithAPIToken(apiToken), bridge.WithMCP(orch.MCPHandler(bridge.Version)),
			// The UI dev server on another port than the default (scripts/dev.sh sets it); see bridge.DefaultUIOrigins.
			bridge.WithUIOrigins(bridge.ParseUIOrigins(os.Getenv("HARNESS_UI_ORIGINS"))),
			bridge.WithMount("/v1/remote", remote.ControlHandler()), bridge.WithMount("/v1/remote/", remote.ControlHandler()))...),
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return baseCtx },
	}
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(ln) }()
	extStartDone := make(chan struct{})
	go func() {
		defer close(extStartDone)
		if err := extMgr.Start(ctx); err != nil {
			slog.Warn("extensions startup", "err", err)
		}
	}()
	go store.TightenPerms()
	go func() {
		t := time.NewTimer(5 * time.Second)
		defer t.Stop()
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			svc.PruneBlobsAll(ctx)
		}
	}()
	provSvc.Watch(ctx, providersWatchEvery)
	slog.Info("harness serving", "addr", ln.Addr().String(), "data_dir", cfg.DataDir)

	select {
	case err := <-serveErr:
		return err
	case <-ctx.Done():
	}

	slog.Info("shutting down")
	remote.Close()
	botsSvc.Stop()
	cancelRequests()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := orch.Shutdown(shutdownCtx); err != nil {
		slog.Error("orchestrator shutdown", "err", err)
	}
	select {
	case <-extStartDone:
	case <-shutdownCtx.Done():
	}
	if err := extMgr.Shutdown(shutdownCtx); err != nil {
		slog.Error("extensions shutdown", "err", err)
	}
	bus.Close()
	cmds.Shutdown(shutdownCtx)
	if err := browserMgr.Shutdown(shutdownCtx); err != nil {
		slog.Error("browser proxy shutdown", "err", err)
	}
	if err := lspMgr.Shutdown(shutdownCtx); err != nil {
		slog.Error("language server shutdown", "err", err)
	}
	if err := termMgr.Shutdown(shutdownCtx); err != nil {
		slog.Error("terminal shutdown", "err", err)
	}
	if err := srv.Shutdown(shutdownCtx); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// setupAPIToken decides the bridge's API token: HARNESS_API_TOKEN when set,
// else a new one written to {data-dir}/api-token (0600); "" with --no-api-token.
// It also keeps the token away from what agents can see: the data directory
// is closed to the file tools and the value is redacted from ACP traces and
// the diagnostics log. Nothing secret is logged.
func setupAPIToken(cfg config.Config) (string, error) {
	local.ProtectDir(cfg.DataDir)
	if cfg.NoAPIToken {
		slog.Warn("bridge API token is off (--no-api-token / HARNESS_NO_API_TOKEN): any local process can call /v1")
		return "", nil
	}
	token, generated, err := apitoken.Resolve(cfg.DataDir, cfg.APIToken)
	if err != nil {
		return "", fmt.Errorf("api token: %w", err)
	}
	acptrace.HideEverywhere(token)
	logRing.Hide(token)
	if generated {
		slog.Info("bridge API token generated", "file", apitoken.Path(cfg.DataDir))
	} else {
		slog.Info("bridge API token taken from " + apitoken.EnvVar)
	}
	return token, nil
}

// loopbackHost is the host an ACP agent on this machine uses to reach the
// bridge: the listen address when it is a loopback IP, else 127.0.0.1 (the MCP
// server itself accepts loopback peers only).
func loopbackHost(a net.Addr) string {
	if t, ok := a.(*net.TCPAddr); ok && t.IP != nil && t.IP.IsLoopback() {
		return t.IP.String()
	}
	return "127.0.0.1"
}

// proxyBlockedPorts are the loopback ports the Browser tab's proxy refuses: the bridge's, and the router's when
// the model calls go to a router on this computer (ANTHROPIC_BASE_URL). The remote-access listener's port is added
// when it opens (setupRemote).
func proxyBlockedPorts(bridgePort int, baseURLs ...string) []int {
	ports := []int{bridgePort}
	for _, baseURL := range baseURLs {
		u, err := url.Parse(strings.TrimSpace(baseURL))
		if err != nil || u.Host == "" {
			continue
		}
		h := u.Hostname()
		if ip := net.ParseIP(h); !strings.EqualFold(h, "localhost") && (ip == nil || !ip.IsLoopback()) {
			continue
		}
		port := 80
		if u.Scheme == "https" {
			port = 443
		}
		if p, err := strconv.Atoi(u.Port()); err == nil {
			port = p
		}
		ports = append(ports, port)
	}
	return ports
}

// isLoopbackAddr is true for a listener bound to a loopback IP; 0.0.0.0 and
// :: (every interface) are not.
// checkNoTokenBind refuses --no-api-token on an address other computers can
// reach: without the token, anyone on the network could drive the harness
// (terminals included).
func checkNoTokenBind(noToken bool, a net.Addr) error {
	if noToken && !isLoopbackAddr(a) {
		return fmt.Errorf("--no-api-token (HARNESS_NO_API_TOKEN) is allowed only on a loopback address, not %s: "+
			"other computers could call every /v1 route", a)
	}
	return nil
}

func isLoopbackAddr(a net.Addr) bool {
	t, ok := a.(*net.TCPAddr)
	return ok && t.IP != nil && t.IP.IsLoopback()
}

func portOf(a net.Addr) string {
	if t, ok := a.(*net.TCPAddr); ok {
		return strconv.Itoa(t.Port)
	}
	_, p, _ := net.SplitHostPort(a.String())
	return p
}

// v7Env reads the v7 settings from the environment (harness.env fills it):
// HARNESS_DEFAULT_ACCESS, the access mode of projects created without one
// ("supervised" by default, "accept_edits", or "full"), and HARNESS_APPROVAL_TIMEOUT, how long
// an approval request waits for an answer before it is denied (a Go duration,
// default 30m; "0" or negative: wait for ever).
func v7Env() (access string, timeout time.Duration, err error) {
	access = os.Getenv("HARNESS_DEFAULT_ACCESS")
	switch access {
	case "":
		access = projectstore.AccessSupervised
	case projectstore.AccessSupervised, projectstore.AccessAcceptEdits, projectstore.AccessFull:
	default:
		return "", 0, fmt.Errorf("HARNESS_DEFAULT_ACCESS must be %q, %q or %q", projectstore.AccessSupervised, projectstore.AccessAcceptEdits, projectstore.AccessFull)
	}
	if v := os.Getenv("HARNESS_APPROVAL_TIMEOUT"); v != "" {
		d, perr := time.ParseDuration(v)
		if perr != nil {
			return "", 0, fmt.Errorf("HARNESS_APPROVAL_TIMEOUT: %w", perr)
		}
		if d == 0 {
			d = -1
		}
		timeout = d
	}
	return access, timeout, nil
}
