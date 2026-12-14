package main

import (
	"bytes"
	"embed"
	"encoding/json"
	"fmt"
	"strings"
)

//go:embed catalog/*.json
var catalogFS embed.FS

type CatPreset struct {
	Name       string            `json:"name"`
	Payload    json.RawMessage   `json:"payload"`
	OmitUnless map[string]string `json:"omitUnless,omitempty"` // drop key K when the request lacks field V
}

type CatMsg struct {
	Action          string      `json:"action"`
	Dir             string      `json:"dir"` // cs2csms | csms2cs
	RequestPresets  []CatPreset `json:"requestPresets"`
	ResponsePresets []CatPreset `json:"responsePresets"`
}

type Catalog struct {
	Key      string   `json:"key"`
	Messages []CatMsg `json:"messages"`
	byAction map[string]*CatMsg
}

var catalogKeys = []string{"ocpp2.0.1", "ocpp1.6", "ocpp2.1"}

// mergeCatalog builds a catalog that "extends" another: the base's messages, categories and
// enums plus the extension's own, with "patch" appending presets/notes to base messages.
// The result lists the extension's own messages and enums under "own".
func mergeCatalog(base, ext []byte) ([]byte, error) {
	var b, e map[string]any
	if err := json.Unmarshal(base, &b); err != nil {
		return nil, err
	}
	if err := json.Unmarshal(ext, &e); err != nil {
		return nil, err
	}
	out := map[string]any{}
	for k, v := range b {
		out[k] = v
	}
	for _, k := range []string{"key", "title", "note"} {
		if v, ok := e[k]; ok {
			out[k] = v
		}
	}
	cats, _ := b["categories"].([]any)
	seen := map[string]bool{}
	for _, c := range cats {
		seen[fmt.Sprint(c)] = true
	}
	for _, c := range asList(e["categories"]) {
		if !seen[fmt.Sprint(c)] {
			cats = append(cats, c)
			seen[fmt.Sprint(c)] = true
		}
	}
	out["categories"] = cats
	enums := map[string]any{}
	for k, v := range asMap(b["enums"]) {
		enums[k] = v
	}
	var ownEnums []string
	for k, v := range asMap(e["enums"]) {
		enums[k] = v
		ownEnums = append(ownEnums, k)
	}
	out["enums"] = enums
	msgs := asList(b["messages"])
	idx := map[string]int{}
	for i, m := range msgs {
		idx[fmt.Sprint(asMap(m)["action"])] = i
	}
	for action, p := range asMap(e["patch"]) {
		i, ok := idx[action]
		if !ok {
			return nil, fmt.Errorf("patch: unknown action %s", action)
		}
		m := map[string]any{}
		for k, v := range asMap(msgs[i]) {
			m[k] = v
		}
		for k, add := range asMap(p) {
			m[k] = append(append([]any{}, asList(m[k])...), asList(add)...)
		}
		msgs[i] = m
	}
	var own []string
	for _, m := range asList(e["messages"]) {
		a := fmt.Sprint(asMap(m)["action"])
		own = append(own, a)
		if i, ok := idx[a]; ok {
			msgs[i] = m
		} else {
			idx[a] = len(msgs)
			msgs = append(msgs, m)
		}
	}
	out["messages"] = msgs
	out["own"] = map[string]any{"messages": own, "enums": ownEnums}
	return json.Marshal(out)
}

func asList(v any) []any {
	l, _ := v.([]any)
	return l
}

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func loadCatalogs() (map[string]*Catalog, map[string][]byte, []byte, error) {
	cats := map[string]*Catalog{}
	raws := map[string][]byte{}
	for _, k := range catalogKeys {
		b, err := catalogFS.ReadFile("catalog/" + k + ".json")
		if err != nil {
			return nil, nil, nil, err
		}
		var head struct {
			Extends string `json:"extends"`
		}
		_ = json.Unmarshal(b, &head)
		if head.Extends != "" {
			base, ok := raws[head.Extends]
			if !ok {
				return nil, nil, nil, fmt.Errorf("catalog %s extends unknown %s", k, head.Extends)
			}
			if b, err = mergeCatalog(base, b); err != nil {
				return nil, nil, nil, fmt.Errorf("catalog %s: %w", k, err)
			}
		}
		var c Catalog
		if err := json.Unmarshal(b, &c); err != nil {
			return nil, nil, nil, fmt.Errorf("catalog %s: %w", k, err)
		}
		c.byAction = map[string]*CatMsg{}
		for i := range c.Messages {
			c.byAction[c.Messages[i].Action] = &c.Messages[i]
		}
		cats[k] = &c
		raws[k] = b
	}
	guide, err := catalogFS.ReadFile("catalog/guide.json")
	if err != nil {
		return nil, nil, nil, err
	}
	return cats, raws, guide, nil
}

// catalogFor maps a negotiated subprotocol to the catalog used for presets.
func catalogFor(subprotocol string, offered []string) string {
	pick := func(p string) string {
		p = strings.ToLower(p)
		if strings.Contains(p, "1.6") || strings.Contains(p, "16") && !strings.Contains(p, "2.") {
			return "ocpp1.6"
		}
		if strings.Contains(p, "2.1") || strings.HasSuffix(p, "ocpp21") {
			return "ocpp2.1"
		}
		return "ocpp2.0.1"
	}
	if subprotocol != "" {
		return pick(subprotocol)
	}
	if len(offered) > 0 {
		return pick(offered[0])
	}
	return "ocpp2.0.1"
}

func prettyJSON(raw json.RawMessage) string {
	var buf bytes.Buffer
	if err := json.Indent(&buf, raw, "", "  "); err != nil {
		return string(raw)
	}
	return buf.String()
}
