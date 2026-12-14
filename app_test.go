package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// ---------- harness ----------

func newTestApp(t *testing.T) (*App, string) {
	t.Helper()
	a, err := newApp(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a.cfg.CallTimeoutSec = 5
	srv := httptest.NewServer(http.HandlerFunc(a.handleOCPP))
	t.Cleanup(srv.Close)
	return a, "ws" + strings.TrimPrefix(srv.URL, "http") + "/ocpp/"
}

type client struct {
	t      *testing.T
	ws     *websocket.Conn
	frames chan []json.RawMessage
	wmu    sync.Mutex
	seq    int
}

func dial(t *testing.T, base, id, proto string) *client {
	t.Helper()
	d := websocket.Dialer{Subprotocols: []string{proto}}
	ws, _, err := d.Dial(base+id, nil)
	if err != nil {
		t.Fatal(err)
	}
	c := &client{t: t, ws: ws, frames: make(chan []json.RawMessage, 100)}
	go func() {
		for {
			_, b, err := ws.ReadMessage()
			if err != nil {
				close(c.frames)
				return
			}
			var arr []json.RawMessage
			if json.Unmarshal(b, &arr) == nil {
				c.frames <- arr
			} else {
				c.frames <- []json.RawMessage{json.RawMessage(`0`), json.RawMessage(fmt.Sprintf("%q", string(b)))}
			}
		}
	}()
	t.Cleanup(func() { ws.Close() })
	return c
}

func (c *client) send(v any) {
	b, _ := json.Marshal(v)
	c.wmu.Lock()
	defer c.wmu.Unlock()
	if err := c.ws.WriteMessage(websocket.TextMessage, b); err != nil {
		c.t.Fatal(err)
	}
}

// call sends a CALL and returns the frame answering it (or nil after the timeout).
func (c *client) call(action string, payload any, wait time.Duration) []json.RawMessage {
	c.seq++
	id := fmt.Sprintf("t-%d", c.seq)
	c.send([]any{2, id, action, payload})
	return c.waitID(id, wait)
}

func (c *client) waitID(id string, wait time.Duration) []json.RawMessage {
	deadline := time.After(wait)
	for {
		select {
		case f, ok := <-c.frames:
			if !ok {
				return nil
			}
			var got string
			if len(f) > 1 {
				_ = json.Unmarshal(f[1], &got)
			}
			if got == id {
				return f
			}
		case <-deadline:
			return nil
		}
	}
}

// waitCall waits for a CALL from the CSMS with the given action.
func (c *client) waitCall(action string, wait time.Duration) []json.RawMessage {
	deadline := time.After(wait)
	for {
		select {
		case f, ok := <-c.frames:
			if !ok {
				return nil
			}
			var typ int
			var act string
			_ = json.Unmarshal(f[0], &typ)
			if typ == 2 && len(f) > 3 {
				_ = json.Unmarshal(f[2], &act)
				if act == action {
					return f
				}
			}
		case <-deadline:
			return nil
		}
	}
}

func onlyConn(t *testing.T, a *App) *Conn {
	t.Helper()
	for i := 0; i < 100; i++ {
		a.mu.Lock()
		n := len(a.order)
		var c *Conn
		if n > 0 {
			c = a.conns[a.order[n-1]]
		}
		a.mu.Unlock()
		if c != nil {
			return c
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("no connection")
	return nil
}

func setPol(t *testing.T, a *App, c *Conn, action string, p Policy) {
	t.Helper()
	if err := a.setPolicy(c.ID, PolicyReq{Action: action, Policy: &p}); err != nil {
		t.Fatal(err)
	}
}

func field(t *testing.T, f []json.RawMessage, path string) string {
	t.Helper()
	if f == nil {
		t.Fatal("no frame")
	}
	v, _ := decodeAny(f[2])
	got := walkAll(v, strings.Split(path, "."))
	if len(got) == 0 {
		return "<missing>"
	}
	return condStr(got[0])
}

const wait = 3 * time.Second

// ---------- reply rules ----------

func TestRuleOnRequestField(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP1", "ocpp2.0.1")
	c := onlyConn(t, a)
	setPol(t, a, c, "TransactionEvent", Policy{Mode: "auto", Rules: []Rule{
		{Conds: []Cond{{Field: "eventType", Op: "eq", Value: "Started"}}, Then: Policy{Mode: "auto", Preset: "Blocked"}},
	}})
	tok := map[string]any{"idToken": "CARD01", "type": "ISO14443"}
	r := cl.call("TransactionEvent", map[string]any{"eventType": "Started", "idToken": tok}, wait)
	if got := field(t, r, "idTokenInfo.status"); got != "Blocked" {
		t.Fatalf("Started: got %s", got)
	}
	r = cl.call("TransactionEvent", map[string]any{"eventType": "Updated", "idToken": tok}, wait)
	if got := field(t, r, "idTokenInfo.status"); got != "Accepted" {
		t.Fatalf("Updated with idToken: got %s", got)
	}
	r = cl.call("TransactionEvent", map[string]any{"eventType": "Updated"}, wait)
	if got := field(t, r, "idTokenInfo.status"); got != "<missing>" {
		t.Fatalf("Updated without idToken: got %s", got)
	}
	// the rule name is recorded on the reply
	a.mu.Lock()
	defer a.mu.Unlock()
	found := false
	for _, e := range c.log {
		if e.Dir == "out" && strings.Contains(e.Note, "规则 1") {
			found = true
		}
	}
	if !found {
		t.Fatal("rule note missing from log")
	}
}

func TestCountRuleAndReset(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP2", "ocpp2.0.1")
	c := onlyConn(t, a)
	setPol(t, a, c, "Authorize", Policy{Mode: "auto", Preset: "Accepted", Rules: []Rule{
		{Name: "first", Conds: []Cond{{Field: "$count", Op: "le", Value: "1"}}, Then: Policy{Mode: "auto", Preset: "Invalid"}},
	}})
	req := map[string]any{"idToken": map[string]any{"idToken": "A", "type": "ISO14443"}}
	want := []string{"Invalid", "Accepted", "Accepted"}
	for i, w := range want {
		if got := field(t, cl.call("Authorize", req, wait), "idTokenInfo.status"); got != w {
			t.Fatalf("call %d: got %s want %s", i+1, got, w)
		}
	}
	if err := a.connSettings(c.ID, ConnSettings{ResetCounts: true}); err != nil {
		t.Fatal(err)
	}
	if got := field(t, cl.call("Authorize", req, wait), "idTokenInfo.status"); got != "Invalid" {
		t.Fatalf("after reset: got %s", got)
	}
}

func TestChargerCountAcrossReconnect(t *testing.T) {
	a, base := newTestApp(t)
	a.cfg.DefaultPolicies["ocpp1.6"] = map[string]Policy{"BootNotification": {Mode: "auto", Preset: "Accepted（心跳 300 秒）", Rules: []Rule{
		{Conds: []Cond{{Field: "$chargerCount", Op: "le", Value: "2"}}, Then: Policy{Mode: "auto", Preset: "Pending（5 秒后重试）"}},
	}}}
	boot := map[string]any{"chargePointVendor": "V", "chargePointModel": "M"}
	cl := dial(t, base, "CP3", "ocpp1.6")
	for i := 0; i < 2; i++ {
		if got := field(t, cl.call("BootNotification", boot, wait), "status"); got != "Pending" {
			t.Fatalf("boot %d: %s", i+1, got)
		}
	}
	cl.ws.Close()
	cl2 := dial(t, base, "CP3", "ocpp1.6")
	if got := field(t, cl2.call("BootNotification", boot, wait), "status"); got != "Accepted" {
		t.Fatalf("after reconnect: %s", got)
	}
}

func TestRawReply(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP4", "ocpp2.0.1")
	c := onlyConn(t, a)
	setPol(t, a, c, "Heartbeat", Policy{Mode: "raw", Raw: `[3, "{{msgId}}", {"currentTime": "{{now}}", "extra": "{{req.x}}"}]`})
	r := cl.call("Heartbeat", map[string]any{"x": "hello"}, wait)
	if got := field(t, r, "extra"); got != "hello" {
		t.Fatalf("raw reply: %s", got)
	}
	// a raw reply with the wrong message ID never answers the request
	setPol(t, a, c, "Heartbeat", Policy{Mode: "raw", Raw: `[3, "wrong-id", {}]`})
	if r := cl.call("Heartbeat", map[string]any{}, 500*time.Millisecond); r != nil {
		t.Fatalf("expected no matching reply, got %s", r)
	}
	if err := checkPolicy(Policy{Mode: "raw"}, true); err == nil {
		t.Fatal("empty raw frame must be rejected")
	}
}

func TestFollowUpAfterAutoReply(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP5", "ocpp2.0.1")
	c := onlyConn(t, a)
	setPol(t, a, c, "Authorize", Policy{Mode: "auto", Preset: "Blocked", After: []FollowUp{{
		Action: "RequestStartTransaction", DelaySec: 0.3,
		Payload: `{"idToken": {"idToken": "{{req.idToken.idToken}}", "type": "{{req.idToken.type}}"}, "remoteStartId": "{{seq}}", "evseId": 1}`,
	}}})
	start := time.Now()
	r := cl.call("Authorize", map[string]any{"idToken": map[string]any{"idToken": "CARD9", "type": "ISO14443"}}, wait)
	if got := field(t, r, "idTokenInfo.status"); got != "Blocked" {
		t.Fatalf("authorize: %s", got)
	}
	f := cl.waitCall("RequestStartTransaction", wait)
	if f == nil {
		t.Fatal("follow-up not sent")
	}
	if time.Since(start) < 250*time.Millisecond {
		t.Fatal("follow-up sent too early")
	}
	v, _ := decodeAny(f[3])
	if got := condStr(walkAll(v, []string{"idToken", "idToken"})[0]); got != "CARD9" {
		t.Fatalf("follow-up idToken: %s", got)
	}
	if got := condStr(walkAll(v, []string{"remoteStartId"})[0]); strings.Contains(got, "{") || strings.Contains(got, `"`) {
		t.Fatalf("remoteStartId not a number: %s", got)
	}
}

func TestFollowUpAfterManualReplyWithPreset(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP6", "ocpp1.6")
	c := onlyConn(t, a)
	setPol(t, a, c, "StartTransaction", Policy{Mode: "manual", After: []FollowUp{{Action: "RemoteStopTransaction", Preset: "结束最近的交易", DelaySec: 0}}})
	cl.seq++
	cl.send([]any{2, "st-1", "StartTransaction", map[string]any{"connectorId": 1, "idTag": "T1", "meterStart": 0, "timestamp": isoTime(time.Now())}})
	var pend *PendingIn
	for i := 0; i < 100 && pend == nil; i++ {
		a.mu.Lock()
		pend = c.pendingIn["st-1"]
		a.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	if pend == nil || len(pend.After) != 1 {
		t.Fatal("manual request not pending with its follow-up")
	}
	if err := a.reply(c.ID, ReplyReq{MsgID: "st-1", Kind: "result", Payload: `{"transactionId": 77, "idTagInfo": {"status": "Accepted"}}`}); err != nil {
		t.Fatal(err)
	}
	if cl.waitID("st-1", wait) == nil {
		t.Fatal("manual reply not received")
	}
	f := cl.waitCall("RemoteStopTransaction", wait)
	if f == nil {
		t.Fatal("follow-up after manual reply not sent")
	}
	if !strings.Contains(string(f[3]), "77") {
		t.Fatalf("follow-up should stop transaction 77: %s", f[3])
	}
}

func TestRuleKeepsActionFollowUps(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CPF", "ocpp2.0.1")
	c := onlyConn(t, a)
	setPol(t, a, c, "Heartbeat", Policy{Mode: "auto",
		After: []FollowUp{{Action: "GetVariables", DelaySec: 0}},
		Rules: []Rule{{Conds: []Cond{{Field: "$count", Op: "ge", Value: "1"}}, Then: Policy{Mode: "auto", After: []FollowUp{{Action: "ClearCache", DelaySec: 0.1}}}}}})
	cl.call("Heartbeat", map[string]any{}, wait)
	if cl.waitCall("GetVariables", wait) == nil || cl.waitCall("ClearCache", wait) == nil {
		t.Fatal("both the action's and the rule's follow-ups must be sent")
	}
}

func TestDefaultPoliciesFallBackTo201(t *testing.T) {
	a, base := newTestApp(t)
	a.cfg.DefaultPolicies["ocpp2.0.1"] = map[string]Policy{"Heartbeat": {Mode: "error", ErrorCode: "InternalError"}}
	dial(t, base, "CP21", "ocpp2.1")
	c := onlyConn(t, a)
	a.mu.Lock()
	p := c.Policies["Heartbeat"]
	a.mu.Unlock()
	if c.Catalog != "ocpp2.1" || p.Mode != "error" {
		t.Fatalf("catalog %s, Heartbeat policy %+v: want the 2.0.1 default", c.Catalog, p)
	}
}

func TestManualRawReply(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP7", "ocpp2.0.1")
	c := onlyConn(t, a)
	setPol(t, a, c, "Heartbeat", Policy{Mode: "manual"})
	cl.send([]any{2, "hb-1", "Heartbeat", map[string]any{}})
	time.Sleep(200 * time.Millisecond)
	if err := a.reply(c.ID, ReplyReq{MsgID: "hb-1", Kind: "raw", Payload: `[4, "{{msgId}}", "GenericError", "test", {}]`}); err != nil {
		t.Fatal(err)
	}
	f := cl.waitID("hb-1", wait)
	if f == nil || string(f[0]) != "4" {
		t.Fatalf("expected CALLERROR, got %s", f)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(c.pendingIn) != 0 {
		t.Fatal("pending not cleared")
	}
}

func TestUnknownActionAndWildcard(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP8", "ocpp2.0.1")
	c := onlyConn(t, a)
	r := cl.call("VendorThing", map[string]any{}, wait)
	if r == nil || string(r[0]) != "4" || string(r[2]) != `"NotImplemented"` {
		t.Fatalf("unknown action: %s", r)
	}
	setPol(t, a, c, "*", Policy{Mode: "auto"})
	r = cl.call("VendorThing", map[string]any{}, wait)
	if r == nil || string(r[0]) != "3" || string(r[2]) != "{}" {
		t.Fatalf("wildcard: %s", r)
	}
	// a known action still uses its own default
	if got := field(t, cl.call("Heartbeat", map[string]any{}, wait), "currentTime"); got == "<missing>" {
		t.Fatal("heartbeat broken by wildcard")
	}
	// a specific policy beats the wildcard
	setPol(t, a, c, "VendorThing", Policy{Mode: "error", ErrorCode: "GenericError"})
	r = cl.call("VendorThing", map[string]any{}, wait)
	if r == nil || string(r[2]) != `"GenericError"` {
		t.Fatalf("specific: %s", r)
	}
}

func TestDataTransferRuleByVendor(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP9", "ocpp2.0.1")
	c := onlyConn(t, a)
	setPol(t, a, c, "DataTransfer", Policy{Mode: "auto", Rules: []Rule{
		{Conds: []Cond{{Field: "vendorId", Op: "eq", Value: "com.example"}, {Field: "messageId", Op: "in", Value: "A, B"}}, Then: Policy{Mode: "auto", Preset: "Accepted"}},
	}})
	cases := []struct {
		req  map[string]any
		want string
	}{
		{map[string]any{"vendorId": "com.example", "messageId": "B"}, "Accepted"},
		{map[string]any{"vendorId": "com.example", "messageId": "C"}, "UnknownVendorId"},
		{map[string]any{"vendorId": "OTHER", "messageId": "A"}, "UnknownVendorId"},
	}
	for _, k := range cases {
		if got := field(t, cl.call("DataTransfer", k.req, wait), "status"); got != k.want {
			t.Fatalf("%v: got %s want %s", k.req, got, k.want)
		}
	}
}

func TestOCPP21SendAndCallResultError(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CP21", "ocpp2.1")
	c := onlyConn(t, a)
	if c.Catalog != "ocpp2.1" {
		t.Fatalf("catalog %s", c.Catalog)
	}
	// 2.0.1 messages still answer on a 2.1 connection, and new 2.1 messages too
	if got := field(t, cl.call("Heartbeat", map[string]any{}, wait), "currentTime"); got == "<missing>" {
		t.Fatal("heartbeat")
	}
	if r := cl.call("BatterySwap", map[string]any{"eventType": "BatteryIn"}, wait); r == nil || string(r[0]) != "3" {
		t.Fatalf("BatterySwap: %s", r)
	}
	cl.send([]any{6, "s-1", "NotifyPeriodicEventStream", map[string]any{"id": 1, "pending": 0, "basetime": "2026-01-01T00:00:00Z", "data": []any{}}})
	if r := cl.waitID("s-1", 400*time.Millisecond); r != nil {
		t.Fatalf("SEND must not be answered: %s", r)
	}
	cl.send([]any{5, "t-1", "FormatViolation", "bad", map[string]any{}})
	time.Sleep(200 * time.Millisecond)
	a.mu.Lock()
	defer a.mu.Unlock()
	var sendSeen, cre bool
	for _, e := range c.log {
		if e.Kind == "send" && e.Action == "NotifyPeriodicEventStream" {
			sendSeen = true
		}
		if e.Dir == "in" && e.Kind == "error" && e.ErrCode == "FormatViolation" && e.Action == "Heartbeat" {
			cre = true
		}
	}
	if !sendSeen || !cre {
		t.Fatalf("send=%v callresulterror=%v", sendSeen, cre)
	}
}

// ---------- catalogs, sets, conditions ----------

func TestCatalogs(t *testing.T) {
	cats, raws, _, err := loadCatalogs()
	if err != nil {
		t.Fatal(err)
	}
	c21 := cats["ocpp2.1"]
	for _, a := range []string{"TransactionEvent", "BatterySwap", "VatNumberValidation", "GetCertificateChainStatus"} {
		if c21.byAction[a] == nil {
			t.Fatalf("2.1 lacks %s", a)
		}
	}
	found := false
	for _, p := range c21.byAction["NotifyEVChargingNeeds"].ResponsePresets {
		if strings.Contains(p.Name, "NoChargingProfile") {
			found = true
		}
	}
	if !found || len(cats["ocpp2.0.1"].byAction["NotifyEVChargingNeeds"].ResponsePresets) != 3 {
		t.Fatal("2.1 patch must extend 2.1 only")
	}
	var head struct {
		Own struct {
			Messages []string `json:"messages"`
		} `json:"own"`
	}
	_ = json.Unmarshal(raws["ocpp2.1"], &head)
	if len(head.Own.Messages) != 28 {
		t.Fatalf("own messages: %d", len(head.Own.Messages))
	}
	for sub, want := range map[string]string{"ocpp2.1": "ocpp2.1", "ocpp2.0.1": "ocpp2.0.1", "ocpp1.6": "ocpp1.6", "": "ocpp2.0.1"} {
		if got := catalogFor(sub, nil); got != want {
			t.Fatalf("catalogFor(%q) = %s", sub, got)
		}
	}
	// every preset payload is valid JSON once placeholders are filled
	for k, c := range cats {
		for _, m := range c.Messages {
			for _, list := range [][]CatPreset{m.RequestPresets, m.ResponsePresets} {
				for _, p := range list {
					if _, err := compactJSON(string(p.Payload)); err != nil {
						t.Fatalf("%s %s %s: %v", k, m.Action, p.Name, err)
					}
				}
			}
		}
	}
}

func TestScenarios(t *testing.T) {
	a, base := newTestApp(t)
	if len(a.scenarios) < 20 {
		t.Fatalf("only %d scenarios", len(a.scenarios))
	}
	for _, s := range a.scenarios {
		cat := a.catalogs[s.Catalog]
		if cat == nil {
			t.Fatalf("%s: unknown catalog %s", s.Name, s.Catalog)
		}
		for action, p := range s.Policies {
			if err := checkPolicy(p, true); err != nil {
				t.Fatalf("%s/%s: %v", s.Name, action, err)
			}
			check := func(q Policy) {
				if q.Preset == "" {
					return
				}
				if tpl, name, _ := a.presetTemplate(s.Catalog, action, "res", q.Preset); name != q.Preset || tpl == "{}" && q.Preset != "空回复 {}" {
					t.Fatalf("%s/%s: preset %q not found", s.Name, action, q.Preset)
				}
			}
			check(p)
			for _, r := range p.Rules {
				check(r.Then)
			}
			for _, f := range p.After {
				if cat.byAction[f.Action] == nil {
					t.Fatalf("%s: follow-up action %s unknown", s.Name, f.Action)
				}
				if f.Preset != "" {
					if _, name, _ := a.presetTemplate(s.Catalog, f.Action, "req", f.Preset); name != f.Preset {
						t.Fatalf("%s: follow-up preset %s/%q not found", s.Name, f.Action, f.Preset)
					}
				}
			}
		}
	}
	cl := dial(t, base, "CPS", "ocpp2.0.1")
	c := onlyConn(t, a)
	if err := a.applyPolicySet(c.ID, ApplySetReq{Name: "交易开始时回复 Blocked", Builtin: true}); err != nil {
		t.Fatal(err)
	}
	r := cl.call("TransactionEvent", map[string]any{"eventType": "Started", "idToken": map[string]any{"idToken": "X", "type": "ISO14443"}}, wait)
	if got := field(t, r, "idTokenInfo.status"); got != "Blocked" {
		t.Fatalf("scenario: %s", got)
	}
	if err := a.applyPolicySet(c.ID, ApplySetReq{Name: "PullDynamicScheduleUpdate 第 3 次起降到 6", Builtin: true}); err == nil {
		t.Fatal("a 2.1 set must not apply to a 2.0.1 connection")
	}
	// save, then re-apply a user set
	if err := a.savePolicySet(SaveSetReq{ConnID: c.ID, Name: "mine"}); err != nil {
		t.Fatal(err)
	}
	if err := a.applyPolicySet(c.ID, ApplySetReq{Name: "全部自动回复（默认）", Builtin: true}); err != nil {
		t.Fatal(err)
	}
	if err := a.applyPolicySet(c.ID, ApplySetReq{Name: "mine"}); err != nil {
		t.Fatal(err)
	}
	a.mu.Lock()
	n := len(c.Policies["TransactionEvent"].Rules)
	a.mu.Unlock()
	if n != 1 {
		t.Fatal("user set not restored")
	}
}

func TestCondOps(t *testing.T) {
	req, _ := decodeAny([]byte(`{"a": "Started", "n": 5, "list": [{"v": "x"}, {"v": "y"}], "b": true}`))
	cases := []struct {
		c    Cond
		want bool
	}{
		{Cond{"a", "eq", "Started"}, true},
		{Cond{"a", "", "Started"}, true},
		{Cond{"a", "ne", "Started"}, false},
		{Cond{"missing", "ne", "x"}, true},
		{Cond{"a", "in", "Ended, Started"}, true},
		{Cond{"a", "notin", "Ended"}, true},
		{Cond{"a", "contains", "tar"}, true},
		{Cond{"a", "notcontains", "tar"}, false},
		{Cond{"a", "prefix", "Sta"}, true},
		{Cond{"a", "regex", "^S.*d$"}, true},
		{Cond{"a", "exists", ""}, true},
		{Cond{"zz", "missing", ""}, true},
		{Cond{"n", "gt", "4"}, true},
		{Cond{"n", "le", "4"}, false},
		{Cond{"n", "ge", "5"}, true},
		{Cond{"n", "lt", "x"}, false},
		{Cond{"list.*.v", "eq", "y"}, true},
		{Cond{"list.1.v", "eq", "x"}, false},
		{Cond{"req.list.0.v", "eq", "x"}, true},
		{Cond{"b", "eq", "true"}, true},
	}
	a := &App{chargerCounts: map[string]int{}}
	c := &Conn{counts: map[string]int{}}
	for _, k := range cases {
		got := a.ruleMatches(c, "X", Rule{Conds: []Cond{k.c}}, req)
		if got != k.want {
			t.Errorf("%+v: got %v", k.c, got)
		}
	}
	if err := checkPolicy(Policy{Mode: "auto", Rules: []Rule{{Conds: []Cond{{"a", "regex", "("}}}}}, true); err == nil {
		t.Error("bad regex accepted")
	}
	if err := checkPolicy(Policy{Mode: "nope"}, true); err == nil {
		t.Error("bad mode accepted")
	}
}

func TestTranslateCatalog(t *testing.T) {
	_, raws, _, _ := loadCatalogs()
	old := dicts["en"]
	dicts["en"] = map[string]string{"心跳，确认连接存活并同步时间。": "Heartbeat.", "当前时间": "Current time"}
	defer func() { dicts["en"] = old }()
	var c struct {
		Messages []struct {
			Action          string `json:"action"`
			Summary         string `json:"summary"`
			ResponsePresets []struct {
				Name  string `json:"name"`
				Label string `json:"label"`
			} `json:"responsePresets"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(translateCatalog(raws["ocpp2.0.1"], "en"), &c); err != nil {
		t.Fatal(err)
	}
	for _, m := range c.Messages {
		if m.Action == "Heartbeat" {
			if m.Summary != "Heartbeat." || m.ResponsePresets[0].Name != "当前时间" || m.ResponsePresets[0].Label != "Current time" {
				t.Fatalf("%+v", m)
			}
			return
		}
	}
	t.Fatal("Heartbeat missing")
}

// dataOf decodes the JSON string carried in a DataTransfer "data" field.
func dataOf(t *testing.T, payload json.RawMessage) (map[string]any, map[string]any) {
	t.Helper()
	var p map[string]any
	if err := json.Unmarshal(payload, &p); err != nil {
		t.Fatal(err)
	}
	s, _ := p["data"].(string)
	var d map[string]any
	if s != "" {
		if err := json.Unmarshal([]byte(s), &d); err != nil {
			t.Fatalf("data is not a JSON string: %q: %v", s, err)
		}
	}
	return p, d
}

func TestPlugAndChargeSet16(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "PNC16", "ocpp1.6")
	c := onlyConn(t, a)
	if err := a.applyPolicySet(c.ID, ApplySetReq{Name: "Plug & Charge（DataTransfer）全部接受", Builtin: true}); err != nil {
		t.Fatal(err)
	}
	pnc := func(mid, data string) []json.RawMessage {
		return cl.call("DataTransfer", map[string]any{"vendorId": "org.openchargealliance.iso15118pnc", "messageId": mid, "data": data}, wait)
	}
	f := pnc("Authorize", `{"idToken":{"idToken":"EMAID0001"}}`)
	if f == nil {
		t.Fatal("no reply")
	}
	p, d := dataOf(t, f[2])
	if p["status"] != "Accepted" || d["certificateStatus"] != "Accepted" {
		t.Fatalf("Authorize reply %s", f[2])
	}
	f = pnc("Get15118EVCertificate", `{"iso15118SchemaVersion":"urn:iso:15118:2:2013:MsgDef","action":"Install","exiRequest":"AA=="}`)
	if _, d = dataOf(t, f[2]); d["status"] != "Accepted" || d["exiResponse"] == "" {
		t.Fatalf("Get15118EVCertificate reply %s", f[2])
	}
	f = cl.call("DataTransfer", map[string]any{"vendorId": "com.other"}, wait)
	if p, _ = dataOf(t, f[2]); p["status"] != "UnknownVendorId" {
		t.Fatalf("other vendor reply %s", f[2])
	}
}

func TestCaliforniaPricingSet16(t *testing.T) {
	a, base := newTestApp(t)
	cl := dial(t, base, "CAL16", "ocpp1.6")
	c := onlyConn(t, a)
	if err := a.applyPolicySet(c.ID, ApplySetReq{Name: "加州计价：自动发送价格和费用", Builtin: true}); err != nil {
		t.Fatal(err)
	}
	expect := func(mid string) map[string]any {
		t.Helper()
		f := cl.waitCall("DataTransfer", 3*time.Second)
		if f == nil {
			t.Fatalf("no %s sent", mid)
		}
		p, d := dataOf(t, f[3])
		if p["vendorId"] != "org.openchargealliance.costmsg" || p["messageId"] != mid {
			t.Fatalf("want %s, got %s", mid, f[3])
		}
		return d
	}
	cl.call("Authorize", map[string]any{"idTag": "CARD77"}, wait)
	if d := expect("SetUserPrice"); d["idToken"] != "CARD77" {
		t.Fatalf("SetUserPrice for %v", d["idToken"])
	}
	f := cl.call("StartTransaction", map[string]any{"connectorId": 1, "idTag": "CARD77", "meterStart": 0, "timestamp": "2026-01-01T00:00:00Z"}, wait)
	var res struct {
		TransactionID float64 `json:"transactionId"`
	}
	_ = json.Unmarshal(f[2], &res)
	if d := expect("RunningCost"); d["transactionId"] != res.TransactionID || d["state"] != "Charging" {
		t.Fatalf("RunningCost %v for transaction %v", d, res.TransactionID)
	}
	cl.call("StopTransaction", map[string]any{"transactionId": res.TransactionID, "meterStop": 100, "timestamp": "2026-01-01T01:00:00Z"}, wait)
	if d := expect("FinalCost"); d["transactionId"] != res.TransactionID {
		t.Fatalf("FinalCost %v for transaction %v", d, res.TransactionID)
	}
}
