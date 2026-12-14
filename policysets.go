package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

func clonePolicies(m map[string]Policy) map[string]Policy {
	out := map[string]Policy{}
	b, _ := json.Marshal(m)
	_ = json.Unmarshal(b, &out)
	return out
}

func loadScenarios() ([]PolicySet, []byte, error) {
	b, err := catalogFS.ReadFile("catalog/scenarios.json")
	if err != nil {
		return nil, nil, err
	}
	var list []PolicySet
	if err := json.Unmarshal(b, &list); err != nil {
		return nil, nil, fmt.Errorf("scenarios.json: %w", err)
	}
	return list, b, nil
}

// catalogFamily lists the catalogs whose presets, sets and defaults a connection may use:
// OCPP 2.1 builds on 2.0.1.
func catalogFamily(cat string) []string {
	if cat == "ocpp2.1" {
		return []string{"ocpp2.1", "ocpp2.0.1"}
	}
	return []string{cat}
}

func setFits(set PolicySet, cat string) bool {
	for _, k := range catalogFamily(cat) {
		if set.Catalog == k {
			return true
		}
	}
	return false
}

type ApplySetReq struct {
	Name    string `json:"name"`
	Builtin bool   `json:"builtin"`
}

// applyPolicySet replaces a connection's reply policies with a named set.
func (a *App) applyPolicySet(connID string, r ApplySetReq) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, err := a.getConn(connID)
	if err != nil {
		return err
	}
	list := a.cfg.PolicySets
	if r.Builtin {
		list = a.scenarios
	}
	for _, set := range list {
		if set.Name != r.Name || !setFits(set, c.Catalog) {
			continue
		}
		for action, p := range set.Policies {
			if err := checkPolicy(p, true); err != nil {
				return fmt.Errorf("%s: %v", action, err)
			}
		}
		c.Policies = clonePolicies(set.Policies)
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", Note: T("已应用回复方案「%s」", tr(set.Name))})
		a.pushConn(c)
		return nil
	}
	return tErr("找不到适用于本连接的方案「%s」", r.Name)
}

type SaveSetReq struct {
	ConnID  string `json:"connId"`
	Catalog string `json:"catalog"`
	Name    string `json:"name"`
	Desc    string `json:"desc"`
	Delete  bool   `json:"delete"`
}

// savePolicySet stores a connection's policies under a name (or deletes a saved set).
func (a *App) savePolicySet(r SaveSetReq) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	r.Name = strings.TrimSpace(r.Name)
	if r.Name == "" {
		return tErr("请填写方案名称")
	}
	var set PolicySet
	if !r.Delete {
		c, err := a.getConn(r.ConnID)
		if err != nil {
			return err
		}
		r.Catalog = c.Catalog
		set = PolicySet{Name: r.Name, Catalog: c.Catalog, Desc: strings.TrimSpace(r.Desc), Policies: clonePolicies(c.Policies)}
	}
	out := a.cfg.PolicySets[:0:0]
	for _, s := range a.cfg.PolicySets {
		if !(s.Name == r.Name && s.Catalog == r.Catalog) {
			out = append(out, s)
		}
	}
	if !r.Delete {
		out = append(out, set)
	}
	a.cfg.PolicySets = out
	if err := saveConfig(a.cfgPath, a.cfg); err != nil {
		return err
	}
	a.hub.broadcast(map[string]any{"t": "config", "config": a.cfg})
	return nil
}
