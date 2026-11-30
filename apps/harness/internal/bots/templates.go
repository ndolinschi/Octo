package bots

type StarterRoutine struct {
	Name            string `json:"name"`
	Instruction     string `json:"instruction"`
	CronExpr        string `json:"cron_expr"`
	ScheduleSummary string `json:"schedule_summary"`
}

type BotTemplate struct {
	ID               string           `json:"id"`
	Name             string           `json:"name"`
	Role             BotRole          `json:"role"`
	Summary          string           `json:"summary"`
	Charter          string           `json:"charter"`
	AvatarIcon       AvatarIcon       `json:"avatar_icon"`
	AvatarColor      AvatarColor      `json:"avatar_color"`
	AccessMode       AccessMode       `json:"access_mode"`
	UnattendedPolicy UnattendedPolicy `json:"unattended_policy"`
	StarterRoutine   *StarterRoutine  `json:"starter_routine,omitempty"`
}

// DefaultTemplates returns the built-in starter bot templates.
func DefaultTemplates() []BotTemplate {
	return []BotTemplate{
		{
			ID:               "octo-hub",
			Name:             "Octo Hub",
			Role:             RoleHub,
			Summary:          "Chief of Staff that triages requests, delegates to specialist bots, and rolls up concise briefs.",
			Charter:          "Act as Chief of Staff for the user's bots. Clarify priorities, delegate focused tasks to specialist spoke bots using structured handoffs, track progress, and publish concise summaries to your Library. Never bypass approval cards or reveal secrets.",
			AvatarIcon:       IconSparkles,
			AvatarColor:      ColorViolet,
			AccessMode:       AccessSupervised,
			UnattendedPolicy: UnattendedDraftOnly,
			StarterRoutine: &StarterRoutine{
				Name:            "Weekday morning brief",
				Instruction:     "Review active handoffs, recent routine runs, and open items across bots. Post a short prioritized morning brief and save it to the Library.",
				CronExpr:        "0 9 * * 1-5",
				ScheduleSummary: "Weekdays around 9:00 AM",
			},
		},
		{
			ID:               "repo-engineer",
			Name:             "Repo Engineer",
			Role:             RoleSpoke,
			Summary:          "Reviews pull requests, investigates failing checks, and drafts focused code fixes in linked projects.",
			Charter:          "Maintain linked repositories: triage pull requests, inspect test and CI failures, write reproducible QA reports, and draft minimal, well-tested patches. Save reports to your Library and wait for user approval before merging or modifying external state.",
			AvatarIcon:       IconCode,
			AvatarColor:      ColorAccent,
			AccessMode:       AccessSupervised,
			UnattendedPolicy: UnattendedDraftOnly,
			StarterRoutine: &StarterRoutine{
				Name:            "Weekday PR & CI check",
				Instruction:     "Check linked repositories for open PRs, failing checks, or stale reviews. Draft a concise status note and save detailed findings to the Library.",
				CronExpr:        "0 10 * * 1-5",
				ScheduleSummary: "Weekdays around 10:00 AM",
			},
		},
		{
			ID:               "computer-admin",
			Name:             "Computer Admin",
			Role:             RoleSpoke,
			Summary:          "Maintains the shared Bots Computer workspace, organizes files, and monitors background processes.",
			Charter:          "Keep the shared Bots Computer workspace clean and reliable. Audit disk usage, organize shared artifacts, verify tooling health, and flag runaway background processes. Pause for approval before deleting non-temporary user files.",
			AvatarIcon:       IconTerminal,
			AvatarColor:      ColorEmerald,
			AccessMode:       AccessSupervised,
			UnattendedPolicy: UnattendedSupervised,
			StarterRoutine: &StarterRoutine{
				Name:            "Daily workspace health check",
				Instruction:     "Inspect workspace disk usage, temporary folders, and active processes. Summarize anomalies and propose cleanup steps without deleting non-temp files.",
				CronExpr:        "0 8 * * *",
				ScheduleSummary: "Daily around 8:00 AM",
			},
		},
		{
			ID:               "digest-watch",
			Name:             "Digest & Research Watch",
			Role:             RoleSpoke,
			Summary:          "Tracks releases, changelogs, and research topics, publishing concise digests to the Library.",
			Charter:          "Monitor designated topics, release notes, and documentation updates. Distill signal from noise with citations, highlight actionable changes, and publish structured markdown digests to your Library.",
			AvatarIcon:       IconRadar,
			AvatarColor:      ColorCyan,
			AccessMode:       AccessSupervised,
			UnattendedPolicy: UnattendedDraftOnly,
			StarterRoutine: &StarterRoutine{
				Name:            "Weekday research digest",
				Instruction:     "Gather updates on tracked topics and release feeds. Produce a concise digest noting only meaningful changes since the previous run and publish it to the Library.",
				CronExpr:        "0 8 * * 1-5",
				ScheduleSummary: "Weekdays around 8:00 AM",
			},
		},
	}
}

// TemplateByID returns a built-in starter template by ID.
func TemplateByID(id string) (BotTemplate, bool) {
	for _, tpl := range DefaultTemplates() {
		if tpl.ID == id {
			return tpl, true
		}
	}
	return BotTemplate{}, false
}

// DefaultSuggestedActions returns starter quick-prompt chips for a bot's empty thread.
func DefaultSuggestedActions(role BotRole) []SuggestedAction {
	if role == RoleHub {
		return []SuggestedAction{
			{
				ID:     "morning-brief",
				Label:  "Run a morning brief",
				Prompt: "Summarize what my bots have been working on and suggest today's top priorities.",
			},
			{
				ID:     "delegate-task",
				Label:  "Delegate to a specialist",
				Prompt: "Break this goal into a structured handoff for the best specialist bot: ",
			},
			{
				ID:     "create-routine",
				Label:  "Create a routine",
				Prompt: "Set up a recurring routine to ",
			},
		}
	}
	return []SuggestedAction{
		{
			ID:     "create-routine",
			Label:  "Create a routine",
			Prompt: "Set up a routine to ",
		},
		{
			ID:     "save-skill",
			Label:  "Save a reusable skill",
			Prompt: "Capture our workflow as a reusable skill for ",
		},
		{
			ID:     "library-report",
			Label:  "Publish a Library note",
			Prompt: "Investigate and publish a concise markdown report to the Library about ",
		},
	}
}
