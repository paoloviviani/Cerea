package opencode

import (
	"slices"
	"strings"
)

// launchStripped are the variables opencode reads that could route a request
// to, or bill it against, anything but the galopin gateway: provider
// credentials and endpoints, and opencode's own permission override. A
// launched opencode starts without them, so the only provider with a usable
// credential is the shim's (OPENCODE_CONFIG). The supervised `opencode serve`
// does not strip them: nothing there is typed by a user, and Cerea's session
// settings pick the model.
var launchStripped = map[string]bool{
	"ANTHROPIC_API_KEY": true, "ANTHROPIC_AUTH_TOKEN": true, "ANTHROPIC_BASE_URL": true,
	"OPENAI_API_KEY": true, "OPENAI_BASE_URL": true, "OPENAI_ORG_ID": true, "OPENAI_PROJECT_ID": true,
	"OPENROUTER_API_KEY": true,
	"GEMINI_API_KEY":     true, "GOOGLE_API_KEY": true, "GOOGLE_GENERATIVE_AI_API_KEY": true,
	"GOOGLE_APPLICATION_CREDENTIALS": true, "GOOGLE_CLOUD_PROJECT": true,
	"GROQ_API_KEY": true, "MISTRAL_API_KEY": true, "XAI_API_KEY": true, "DEEPSEEK_API_KEY": true,
	"TOGETHER_API_KEY": true, "TOGETHERAI_API_KEY": true, "FIREWORKS_API_KEY": true,
	"CEREBRAS_API_KEY": true, "PERPLEXITY_API_KEY": true, "COHERE_API_KEY": true,
	"HF_TOKEN": true, "HUGGINGFACE_API_KEY": true, "AI_GATEWAY_API_KEY": true,
	"AZURE_OPENAI_API_KEY": true, "AZURE_OPENAI_ENDPOINT": true, "AZURE_API_KEY": true, "AZURE_RESOURCE_NAME": true,
	"AWS_BEARER_TOKEN_BEDROCK": true,
	"OPENCODE_PERMISSION":      true, "OPENCODE_MODEL": true, "OPENCODE_API_KEY": true,
}

// LaunchStripped reports the variable names LaunchEnv removes, for the docs
// and tests.
func LaunchStripped() []string {
	out := make([]string, 0, len(launchStripped))
	for k := range launchStripped {
		out = append(out, k)
	}
	return out
}

// LaunchEnv is the environment for an interactive opencode a user starts
// themselves (`galopin launch opencode`): exactly what the supervised
// `opencode serve` gets from childEnv (OPENCODE_CONFIG, TMPDIR, the project
// config switch, the permission floor and its plugin), minus inherited provider credentials
// and selectors, and without the server password or galopin's tool relay
// (there is no Cerea to answer them).
func LaunchEnv(cfg Config) ([]string, error) {
	env, err := childEnv(cfg)
	if err != nil {
		return nil, err
	}
	kept := env[:0]
	for _, kv := range env {
		name, _, _ := strings.Cut(kv, "=")
		if launchStripped[name] || name == "OPENCODE_SERVER_PASSWORD" || name == "OPENCODE_SERVER_USERNAME" {
			continue
		}
		kept = append(kept, kv)
	}
	return kept, nil
}

// LaunchArgs is the argument vector for the interactive opencode: the user's own
// arguments, plus --standalone. Without it opencode 2 uses a background service
// that keeps the environment of whoever started it, so this launch's config
// would not apply, and the service would outlive the launch. It is left out when
// the arguments name a server, or a command that does not take it.
func LaunchArgs(cfg Config, user []string) []string {
	args := append([]string(nil), user...)
	for _, a := range args {
		if a == "--" {
			break
		}
		if a == "--standalone" || a == "--server" || strings.HasPrefix(a, "--server=") {
			return args
		}
	}
	at, ok := standaloneAt(args)
	if !ok {
		return args
	}
	return slices.Insert(args, at, "--standalone")
}

// standaloneCommands are opencode 2.5.1's commands that take --standalone, true,
// or take it only on some of their subcommands. A command listed with false and
// no entry in standaloneSubcommands does not.
var standaloneCommands = map[string]bool{
	"api": true, "auth": true, "machine": true, "mini": true, "models": true,
	"reload": true, "run": true, "session": true, "stats": true,
	"acp": false, "debug": false, "mcp": false, "pair": false, "plugin": false, "serve": false,
	"service": false, "uninstall": false, "update": false, "upgrade": false,
}

var standaloneSubcommands = map[string][]string{
	"auth":    {"list", "login", "logout", "export", "import", "switch"},
	"debug":   {"agents", "config"},
	"machine": {"add", "list", "remove", "update"},
	"mcp":     {"list", "auth", "logout"},
	"plugin":  {"list", "check", "update"},
	"session": {"list", "delete", "export", "import"},
}

// standaloneAt is where --standalone goes: after the command (and subcommand)
// that takes it, or first for the interactive client, whose only positional
// argument is a directory.
func standaloneAt(args []string) (int, bool) {
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--":
			return 0, true
		case a == "--session" || a == "-s" || a == "--prompt" || a == "-p" || a == "--log-level" || a == "--completions":
			i++ // its value
			continue
		case strings.HasPrefix(a, "-"):
			continue
		}
		takes, command := standaloneCommands[a]
		if !command {
			return 0, true
		}
		for j := i + 1; j < len(args); j++ {
			switch s := args[j]; {
			case s == "--log-level" || s == "--completions":
				j++ // its value
				continue
			case s != "--" && strings.HasPrefix(s, "-"):
				continue
			case slices.Contains(standaloneSubcommands[a], s):
				return j + 1, true
			}
			break
		}
		return i + 1, takes
	}
	return 0, true
}
