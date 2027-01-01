package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
)

// gooseSourceRefusal says why a delegation under Cerea's settings may not run
// the recipe or agent file that name stands for, "" when it may. It looks where
// goose 1.63 looks (summon's discover_filesystem_sources) with configDir its
// config directory, and wants one file only, so that goose's order between two
// never matters.
func gooseSourceRefusal(configDir, home, workspaceDir, name string) string {
	var recipes, agents []string
	recipeDirs := []string{workspaceDir, filepath.Join(workspaceDir, ".goose", "recipes"), filepath.Join(workspaceDir, ".agents", "recipes"),
		filepath.Join(home, ".goose", "recipes"), filepath.Join(configDir, "recipes"), filepath.Join(home, ".agents", "recipes")}
	agentDirs := []string{filepath.Join(workspaceDir, ".goose", "agents"), filepath.Join(workspaceDir, ".claude", "agents"), filepath.Join(workspaceDir, ".agents", "agents"),
		filepath.Join(home, ".goose", "agents"), filepath.Join(home, ".agents", "agents"), filepath.Join(configDir, "agents"), filepath.Join(home, ".claude", "agents")}
	// a folder reached twice (the workspace is the home) holds one file, not two
	seen := map[string]bool{}
	each := func(dirs []string, f func(path, ext string) error) error {
		clear(seen)
		for _, dir := range dirs {
			real, err := filepath.EvalSymlinks(dir)
			if errors.Is(err, fs.ErrNotExist) || seen[real] {
				continue
			}
			if err != nil {
				return err
			}
			seen[real] = true
			entries, err := os.ReadDir(real)
			if err != nil {
				return err
			}
			for _, e := range entries {
				if err := f(filepath.Join(real, e.Name()), strings.TrimPrefix(filepath.Ext(e.Name()), ".")); err != nil {
					return err
				}
			}
		}
		return nil
	}
	err := each(recipeDirs, func(path, ext string) error {
		if (ext == "yaml" || ext == "yml" || ext == "json") && strings.TrimSuffix(filepath.Base(path), "."+ext) == name {
			recipes = append(recipes, path)
		}
		return nil
	})
	if err == nil {
		err = each(agentDirs, func(path, ext string) error {
			if ext != "md" {
				return nil
			}
			body, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			if agentFileName(body) == name {
				agents = append(agents, path)
			}
			return nil
		})
	}
	switch {
	case err != nil:
		return fmt.Sprintf("the recipes and agent files of this computer could not all be read (%v).", err)
	case len(recipes)+len(agents) == 0:
		return fmt.Sprintf("no recipe or agent file named %q was found.", name)
	case len(recipes)+len(agents) > 1:
		return fmt.Sprintf("more than one file is named %q: %s.", name, strings.Join(append(recipes, agents...), ", "))
	case len(agents) == 1:
		return "" // goose reads a name, a description, a model and the text from one
	}
	body, err := os.ReadFile(recipes[0])
	if err != nil {
		return fmt.Sprintf("the recipe %s could not be read.", recipes[0])
	}
	if why := gooseRecipeRefusal(body); why != "" {
		return fmt.Sprintf("the recipe %s %s", recipes[0], why)
	}
	return ""
}

// agentFileName is the name in an agent file's front matter, "" for a file that
// is no agent.
func agentFileName(body []byte) string {
	rest, ok := strings.CutPrefix(strings.ReplaceAll(string(body), "\r\n", "\n"), "---\n")
	if !ok {
		return ""
	}
	front, _, ok := strings.Cut(rest, "\n---")
	var meta struct {
		Name string `yaml:"name"`
	}
	if !ok || yaml.Unmarshal([]byte(front), &meta) != nil {
		return ""
	}
	return meta.Name
}

// The keys of a recipe that change nothing but what the subagent is told, and of
// its settings those that change neither the provider nor how it asks.
var (
	plainRecipeKeys     = []string{"version", "title", "description", "instructions", "prompt", "activities", "author", "parameters", "response", "settings"}
	plainRecipeSettings = []string{"temperature", "max_turns", "goose_model"}
)

// gooseRecipeRefusal says what in a recipe keeps it from running here. A
// template is rendered with the model's parameters before it is read, so that it
// can say anything.
func gooseRecipeRefusal(body []byte) string {
	for _, mark := range []string{"{{", "{%", "{#"} {
		if bytes.Contains(body, []byte(mark)) {
			return "is a template."
		}
	}
	dec := yaml.NewDecoder(bytes.NewReader(body))
	var doc, more yaml.Node
	if err := dec.Decode(&doc); err != nil || !errors.Is(dec.Decode(&more), io.EOF) ||
		len(doc.Content) != 1 || doc.Content[0].Kind != yaml.MappingNode {
		return "could not be read as one recipe."
	}
	other := func(m *yaml.Node, known []string) string {
		for i := 0; i+1 < len(m.Content); i += 2 {
			if k := m.Content[i]; k.Kind != yaml.ScalarNode || !slices.Contains(known, k.Value) {
				return k.Value
			}
		}
		return ""
	}
	top := doc.Content[0]
	if k := other(top, plainRecipeKeys); k != "" {
		return fmt.Sprintf("sets %q.", k)
	}
	for i := 0; i+1 < len(top.Content); i += 2 {
		if top.Content[i].Value != "settings" {
			continue
		}
		if v := top.Content[i+1]; v.Kind != yaml.MappingNode {
			return "sets \"settings\"."
		} else if k := other(v, plainRecipeSettings); k != "" {
			return fmt.Sprintf("sets %q.", k)
		}
	}
	return ""
}
