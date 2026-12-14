package main

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

// ---------- policy resolution ----------

// basePolicy is the action's own policy: connection override, saved default, built-in auto
// reply for catalog actions, then the "*" policy for actions the catalog does not know.
func (a *App) basePolicy(c *Conn, action string) Policy {
	if p, ok := c.Policies[action]; ok {
		return p
	}
	if m, ok := a.cfg.DefaultPolicies[c.Catalog]; ok {
		if p, ok := m[action]; ok {
			return p
		}
	}
	if cat := a.catalogs[c.Catalog]; cat != nil {
		if _, ok := cat.byAction[action]; ok {
			return Policy{Mode: "auto"}
		}
	}
	if p, ok := c.Policies["*"]; ok {
		return p
	}
	if m, ok := a.cfg.DefaultPolicies[c.Catalog]; ok {
		if p, ok := m["*"]; ok {
			return p
		}
	}
	return Policy{Mode: "error", ErrorCode: "NotImplemented", ErrorDesc: "Unknown action"}
}

// resolvePolicy picks the policy for one request and names the rule that chose it ("" = none).
// Caller holds a.mu and has already counted the request.
func (a *App) resolvePolicy(c *Conn, action string, req any) (Policy, string) {
	base := a.basePolicy(c, action)
	pol, name := base, ""
	for i, r := range base.Rules {
		if r.Off || !a.ruleMatches(c, action, r, req) {
			continue
		}
		pol = r.Then
		// follow-ups of the action itself always run; the rule's own come after them
		pol.After = append(append([]FollowUp{}, base.After...), r.Then.After...)
		name = r.Name
		if name == "" {
			name = T("规则 %d", i+1)
		}
		break
	}
	pol.Rules = nil
	if c.ManualAll {
		pol.Mode = "manual"
	}
	return pol, name
}

func (a *App) ruleMatches(c *Conn, action string, r Rule, req any) bool {
	for _, cd := range r.Conds {
		if strings.TrimSpace(cd.Field) == "" {
			continue
		}
		if !condMatches(cd, a.condValues(c, action, strings.TrimSpace(cd.Field), req)) {
			return false
		}
	}
	return true
}

func (a *App) condValues(c *Conn, action, field string, req any) []any {
	switch field {
	case "$count":
		return []any{c.counts[action]}
	case "$chargerCount":
		return []any{a.chargerCounts[c.ChargerID+"|"+action]}
	case "$chargerId":
		return []any{c.ChargerID}
	}
	field = strings.TrimPrefix(field, "req.")
	return walkAll(req, strings.Split(field, "."))
}

// walkAll follows a dotted path; "*" matches every element of an array (or value of an object).
func walkAll(v any, parts []string) []any {
	if len(parts) == 0 {
		return []any{v}
	}
	p, rest := parts[0], parts[1:]
	var out []any
	switch t := v.(type) {
	case map[string]any:
		if p == "*" {
			for _, x := range t {
				out = append(out, walkAll(x, rest)...)
			}
		} else if x, ok := t[p]; ok {
			out = walkAll(x, rest)
		}
	case []any:
		if p == "*" {
			for _, x := range t {
				out = append(out, walkAll(x, rest)...)
			}
		} else if i, err := strconv.Atoi(p); err == nil && i >= 0 && i < len(t) {
			out = walkAll(t[i], rest)
		}
	}
	return out
}

func condStr(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case json.Number:
		return t.String()
	case nil:
		return "null"
	case bool, int, int64, float64:
		return fmt.Sprint(t)
	}
	b, _ := json.Marshal(v)
	return string(b)
}

func condNum(v any) (float64, bool) {
	switch t := v.(type) {
	case int:
		return float64(t), true
	case json.Number:
		f, err := t.Float64()
		return f, err == nil
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
		return f, err == nil
	}
	return 0, false
}

var reCache sync.Map

func cachedRegexp(s string) (*regexp.Regexp, error) {
	if r, ok := reCache.Load(s); ok {
		return r.(*regexp.Regexp), nil
	}
	r, err := regexp.Compile(s)
	if err != nil {
		return nil, err
	}
	reCache.Store(s, r)
	return r, nil
}

func splitList(s string) []string {
	var out []string
	for _, x := range strings.Split(s, ",") {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return out
}

// condMatches applies one operator to the values found at the condition's path.
// Positive operators match when any value satisfies them; ne / notin / notcontains are
// their negations, so they also match when the field is absent.
func condMatches(cd Cond, vals []any) bool {
	any1 := func(f func(v any) bool) bool {
		for _, v := range vals {
			if f(v) {
				return true
			}
		}
		return false
	}
	val := cd.Value
	num := func(cmp func(a, b float64) bool) bool {
		want, err := strconv.ParseFloat(strings.TrimSpace(val), 64)
		if err != nil {
			return false
		}
		return any1(func(v any) bool { f, ok := condNum(v); return ok && cmp(f, want) })
	}
	in := func() bool {
		list := splitList(val)
		return any1(func(v any) bool {
			s := condStr(v)
			for _, x := range list {
				if s == x {
					return true
				}
			}
			return false
		})
	}
	switch cd.Op {
	case "", "eq":
		return any1(func(v any) bool { return condStr(v) == val })
	case "ne":
		return !any1(func(v any) bool { return condStr(v) == val })
	case "in":
		return in()
	case "notin":
		return !in()
	case "contains":
		return any1(func(v any) bool { return strings.Contains(condStr(v), val) })
	case "notcontains":
		return !any1(func(v any) bool { return strings.Contains(condStr(v), val) })
	case "prefix":
		return any1(func(v any) bool { return strings.HasPrefix(condStr(v), val) })
	case "regex":
		re, err := cachedRegexp(val)
		return err == nil && any1(func(v any) bool { return re.MatchString(condStr(v)) })
	case "exists":
		return len(vals) > 0
	case "missing":
		return len(vals) == 0
	case "gt":
		return num(func(a, b float64) bool { return a > b })
	case "ge":
		return num(func(a, b float64) bool { return a >= b })
	case "lt":
		return num(func(a, b float64) bool { return a < b })
	case "le":
		return num(func(a, b float64) bool { return a <= b })
	}
	return false
}

var validModes = map[string]bool{"auto": true, "manual": true, "delay": true, "noreply": true, "error": true, "raw": true}
var validOps = map[string]bool{"": true, "eq": true, "ne": true, "in": true, "notin": true, "contains": true, "notcontains": true,
	"prefix": true, "regex": true, "exists": true, "missing": true, "gt": true, "ge": true, "lt": true, "le": true}

// checkPolicy validates a policy before it is stored.
func checkPolicy(p Policy, top bool) error {
	if !validModes[p.Mode] {
		return tErr("未知的回复方式 %q", p.Mode)
	}
	if p.Mode == "delay" && p.DelayMs < 0 {
		return tErr("延时不能为负数")
	}
	if p.Mode == "raw" && strings.TrimSpace(p.Raw) == "" {
		return tErr("原始帧回复：内容不能为空")
	}
	for i, f := range p.After {
		if strings.TrimSpace(f.Action) == "" {
			return tErr("第 %d 条跟进指令没有填写 Action", i+1)
		}
		if f.DelaySec < 0 {
			return tErr("第 %d 条跟进指令的延时不能为负数", i+1)
		}
		if strings.TrimSpace(f.Payload) != "" {
			if _, err := compactJSON(phBare.ReplaceAllString(phQuoted.ReplaceAllString(f.Payload, "0"), "0")); err != nil {
				return tErr("第 %d 条跟进指令：%v", i+1, err)
			}
		}
	}
	if !top && len(p.Rules) > 0 {
		return tErr("规则里不能再嵌套规则")
	}
	for i, r := range p.Rules {
		for _, cd := range r.Conds {
			if !validOps[cd.Op] {
				return tErr("规则 %d：未知的比较方式 %q", i+1, cd.Op)
			}
			if cd.Op == "regex" {
				if _, err := regexp.Compile(cd.Value); err != nil {
					return tErr("规则 %d：正则表达式错误：%v", i+1, err)
				}
			}
		}
		if err := checkPolicy(r.Then, false); err != nil {
			return tErr("规则 %d：%v", i+1, err)
		}
	}
	return nil
}
