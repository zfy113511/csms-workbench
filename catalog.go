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

var catalogKeys = []string{"ocpp2.0.1", "ocpp1.6"}

func loadCatalogs() (map[string]*Catalog, map[string][]byte, []byte, error) {
	cats := map[string]*Catalog{}
	raws := map[string][]byte{}
	for _, k := range catalogKeys {
		b, err := catalogFS.ReadFile("catalog/" + k + ".json")
		if err != nil {
			return nil, nil, nil, err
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
