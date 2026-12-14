package main

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// Policy decides how the CSMS answers one kind of request from the charger.
type Policy struct {
	Mode      string     `json:"mode"` // auto | manual | delay | noreply | error | raw
	Preset    string     `json:"preset,omitempty"`
	DelayMs   int        `json:"delayMs,omitempty"`
	ErrorCode string     `json:"errorCode,omitempty"`
	ErrorDesc string     `json:"errorDesc,omitempty"`
	Raw       string     `json:"raw,omitempty"`   // raw mode: the whole reply frame as a template ({{msgId}} = the request's ID)
	After     []FollowUp `json:"after,omitempty"` // CSMS calls sent automatically once the request has been handled
	Rules     []Rule     `json:"rules,omitempty"` // conditional variants, first match wins (only on the action's own policy)
}

// Rule replaces the action's policy when all of its conditions match the request.
type Rule struct {
	Name  string `json:"name,omitempty"`
	Off   bool   `json:"off,omitempty"`
	Conds []Cond `json:"conds"`
	Then  Policy `json:"then"`
}

// Cond tests one field of the request (dotted path, * = any array element) or a counter:
// $count (this action on this connection, the current request included), $chargerCount
// (same, across reconnects of this charger ID) and $chargerId.
type Cond struct {
	Field string `json:"field"`
	Op    string `json:"op"` // eq ne in notin contains notcontains prefix regex exists missing gt ge lt le
	Value string `json:"value,omitempty"`
}

// FollowUp is a CSMS call scheduled after a request has been handled.
type FollowUp struct {
	Action   string  `json:"action"`
	Preset   string  `json:"preset,omitempty"`
	Payload  string  `json:"payload,omitempty"` // custom template; overrides Preset when set
	DelaySec float64 `json:"delaySec"`
}

// PolicySet is a named set of reply policies that can be applied to a connection.
type PolicySet struct {
	Name     string            `json:"name"`
	Catalog  string            `json:"catalog"`
	Desc     string            `json:"desc,omitempty"`
	Policies map[string]Policy `json:"policies"`
}

type Preset struct {
	Name    string `json:"name"`
	Payload string `json:"payload"`
}

type AuthEntry struct {
	ChargerID string `json:"chargerId"`
	Password  string `json:"password"`
}

type Config struct {
	ListenIP            string                       `json:"listenIp"`
	Port                int                          `json:"port"`
	PathHint            string                       `json:"pathHint"`
	TLS                 bool                         `json:"tls"`
	CertFile            string                       `json:"certFile"`
	KeyFile             string                       `json:"keyFile"`
	RequestClientCert   bool                         `json:"requestClientCert"`
	AutoStart           bool                         `json:"autoStart"`
	HandshakeMode       string                       `json:"handshakeMode"` // auto | manual | reject
	HandshakeTimeoutSec int                          `json:"handshakeTimeoutSec"`
	RejectStatus        int                          `json:"rejectStatus"`
	SubprotocolMode     string                       `json:"subprotocolMode"` // auto | client-first | none | <forced value>
	PreferredProtocols  []string                     `json:"preferredProtocols"`
	AuthMode            string                       `json:"authMode"` // off | check
	AuthCheckUser       bool                         `json:"authCheckUser"`
	AuthPasswords       []AuthEntry                  `json:"authPasswords"`
	CallTimeoutSec      int                          `json:"callTimeoutSec"`
	DefaultPolicies     map[string]map[string]Policy `json:"defaultPolicies"` // catalog -> action -> policy
	UserPresets         map[string][]Preset          `json:"userPresets"`     // "catalog|action|req|res" -> presets
	PolicySets          []PolicySet                  `json:"policySets"`
	Lang                string                       `json:"lang"` // zh | en | ja | "" (not chosen yet)
}

func defaultConfig() Config {
	return Config{
		ListenIP:            "0.0.0.0",
		Port:                9000,
		PathHint:            "/ocpp/",
		AutoStart:           true,
		HandshakeMode:       "auto",
		HandshakeTimeoutSec: 120,
		RejectStatus:        401,
		SubprotocolMode:     "auto",
		PreferredProtocols:  []string{"ocpp2.0.1", "ocpp2.1", "ocpp1.6"},
		AuthMode:            "off",
		CallTimeoutSec:      30,
		DefaultPolicies:     map[string]map[string]Policy{},
		UserPresets:         map[string][]Preset{},
	}
}

func (c *Config) normalize() {
	d := defaultConfig()
	if c.ListenIP == "" {
		c.ListenIP = d.ListenIP
	}
	if c.Port <= 0 || c.Port > 65535 {
		c.Port = d.Port
	}
	if c.HandshakeMode == "" {
		c.HandshakeMode = d.HandshakeMode
	}
	if c.HandshakeTimeoutSec <= 0 {
		c.HandshakeTimeoutSec = d.HandshakeTimeoutSec
	}
	if c.RejectStatus < 400 || c.RejectStatus > 599 {
		c.RejectStatus = d.RejectStatus
	}
	if c.SubprotocolMode == "" {
		c.SubprotocolMode = d.SubprotocolMode
	}
	if len(c.PreferredProtocols) == 0 {
		c.PreferredProtocols = d.PreferredProtocols
	}
	if c.AuthMode == "" {
		c.AuthMode = d.AuthMode
	}
	if c.CallTimeoutSec <= 0 {
		c.CallTimeoutSec = d.CallTimeoutSec
	}
	if c.DefaultPolicies == nil {
		c.DefaultPolicies = map[string]map[string]Policy{}
	}
	if c.UserPresets == nil {
		c.UserPresets = map[string][]Preset{}
	}
	if c.AuthPasswords == nil {
		c.AuthPasswords = []AuthEntry{}
	}
	if c.PolicySets == nil {
		c.PolicySets = []PolicySet{}
	}
}

func loadConfig(path string) Config {
	c := defaultConfig()
	if b, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(b, &c)
	}
	c.normalize()
	return c
}

func saveConfig(path string, c Config) error {
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
