package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const maxLogInMemory = 5000

type LogEntry struct {
	Seq     int64           `json:"seq"`
	Time    string          `json:"time"`
	Dir     string          `json:"dir"`  // in | out | sys
	Kind    string          `json:"kind"` // call | result | error | raw | ping | pong | open | close | note | bad
	MsgID   string          `json:"msgId,omitempty"`
	Action  string          `json:"action,omitempty"`
	Payload json.RawMessage `json:"payload,omitempty"`
	ErrCode string          `json:"errCode,omitempty"`
	ErrDesc string          `json:"errDesc,omitempty"`
	Raw     string          `json:"raw,omitempty"`
	Note    string          `json:"note,omitempty"`
	Rel     int64           `json:"rel,omitempty"`
	How     string          `json:"how,omitempty"` // auto | manual | delay | policy
}

type SysEvent struct {
	Time  string `json:"time"`
	Level string `json:"level"` // info | warn | error
	Text  string `json:"text"`
}

type PendingIn struct {
	MsgID      string          `json:"msgId"`
	Action     string          `json:"action"`
	Payload    json.RawMessage `json:"payload"`
	ReceivedAt string          `json:"receivedAt"`
	LogSeq     int64           `json:"logSeq"`
	Mode       string          `json:"mode"` // manual | delay
	DueAt      string          `json:"dueAt,omitempty"`
	Suggested  string          `json:"suggested"`
	Preset     string          `json:"preset"`
	timer      *time.Timer
}

type OutCall struct {
	MsgID   string          `json:"msgId"`
	Action  string          `json:"action"`
	Payload json.RawMessage `json:"payload"`
	SentAt  string          `json:"sentAt"`
	Status  string          `json:"status"` // waiting | result | error | timeout | late
	LogSeq  int64           `json:"logSeq"`
	RespSeq int64           `json:"respSeq,omitempty"`
	sentAt  time.Time
}

type TxInfo struct {
	ID        any    `json:"id"`
	LastEvent string `json:"lastEvent"`
	IdToken   string `json:"idToken,omitempty"`
	Updated   string `json:"updated"`
}

type HandshakeInfo struct {
	Path        string              `json:"path"`
	Remote      string              `json:"remote"`
	Offered     []string            `json:"offered"`
	Headers     map[string][]string `json:"headers"`
	HasAuth     bool                `json:"hasAuth"`
	AuthUser    string              `json:"authUser,omitempty"`
	AuthPass    string              `json:"authPass,omitempty"`
	AuthResult  string              `json:"authResult"`
	TLS         bool                `json:"tls"`
	ClientCert  string              `json:"clientCert,omitempty"`
	Subprotocol string              `json:"subprotocol"`
}

type Conn struct {
	ID          string
	ChargerID   string
	Catalog     string
	State       string // open | closing | closed
	ConnectedAt time.Time
	ClosedAt    time.Time
	CloseInfo   string
	AutoPong    bool
	ManualAll   bool
	Policies    map[string]Policy
	HS          HandshakeInfo
	Boot        string
	Connectors  map[string]string
	Txs         map[string]*TxInfo
	LastTx      any
	LastIdToken string

	log        []LogEntry
	pendingIn  map[string]*PendingIn
	calls      []*OutCall
	logFile    *os.File
	ws         *websocket.Conn
	wmu        sync.Mutex
	closeTimer *time.Timer
	abrupt     bool
}

type ConnView struct {
	ID          string            `json:"id"`
	ChargerID   string            `json:"chargerId"`
	Catalog     string            `json:"catalog"`
	State       string            `json:"state"`
	ConnectedAt string            `json:"connectedAt"`
	ClosedAt    string            `json:"closedAt,omitempty"`
	CloseInfo   string            `json:"closeInfo,omitempty"`
	AutoPong    bool              `json:"autoPong"`
	ManualAll   bool              `json:"manualAll"`
	Policies    map[string]Policy `json:"policies"`
	HS          HandshakeInfo     `json:"hs"`
	Boot        string            `json:"boot,omitempty"`
	Connectors  map[string]string `json:"connectors"`
	Txs         []*TxInfo         `json:"txs"`
	LastTx      any               `json:"lastTx,omitempty"`
	LastIdToken string            `json:"lastIdToken,omitempty"`
	PendingIn   []*PendingIn      `json:"pendingIn"`
	Calls       []*OutCall        `json:"calls"`
}

type App struct {
	mu         sync.Mutex
	cfg        Config
	dataDir    string
	webDir     string
	cfgPath    string
	catalogs   map[string]*Catalog
	catalogRaw map[string][]byte
	guideRaw   []byte
	hub        *Hub

	listener   *ocppListener
	listenErr  string
	conns      map[string]*Conn
	order      []string
	handshakes map[string]*PendingHandshake
	sys        []SysEvent
	nextConn   int64
	nextHS     int64
	logSeq     int64
	tmplSeq    int64
}

func newApp(dataDir string) (*App, error) {
	cats, raws, guide, err := loadCatalogs()
	if err != nil {
		return nil, err
	}
	a := &App{
		dataDir:    dataDir,
		cfgPath:    filepath.Join(dataDir, "config.json"),
		catalogs:   cats,
		catalogRaw: raws,
		guideRaw:   guide,
		hub:        newHub(),
		conns:      map[string]*Conn{},
		handshakes: map[string]*PendingHandshake{},
	}
	a.cfg = loadConfig(a.cfgPath)
	a.tmplSeq = time.Now().Unix() % 100000
	return a, nil
}

func nowStr() string { return time.Now().Format(time.RFC3339Nano) }

// ---------- events (caller holds a.mu) ----------

func (a *App) sysLog(level, format string, args ...any) {
	e := SysEvent{Time: nowStr(), Level: level, Text: fmt.Sprintf(format, args...)}
	a.sys = append(a.sys, e)
	if len(a.sys) > 1000 {
		a.sys = a.sys[len(a.sys)-1000:]
	}
	a.hub.broadcast(map[string]any{"t": "sys", "e": e})
}

func (a *App) addLog(c *Conn, e LogEntry) LogEntry {
	a.logSeq++
	e.Seq = a.logSeq
	e.Time = nowStr()
	c.log = append(c.log, e)
	if len(c.log) > maxLogInMemory {
		c.log = c.log[len(c.log)-maxLogInMemory:]
	}
	if c.logFile != nil {
		b, _ := json.Marshal(e)
		_, _ = c.logFile.Write(append(b, '\n'))
	}
	a.hub.broadcast(map[string]any{"t": "log", "conn": c.ID, "e": e})
	return e
}

func (a *App) connView(c *Conn) ConnView {
	v := ConnView{
		ID: c.ID, ChargerID: c.ChargerID, Catalog: c.Catalog, State: c.State,
		ConnectedAt: c.ConnectedAt.Format(time.RFC3339Nano), CloseInfo: c.CloseInfo,
		AutoPong: c.AutoPong, ManualAll: c.ManualAll, Policies: c.Policies, HS: c.HS,
		Boot: c.Boot, Connectors: c.Connectors, LastTx: c.LastTx, LastIdToken: c.LastIdToken,
		PendingIn: []*PendingIn{}, Calls: c.calls, Txs: []*TxInfo{},
	}
	if !c.ClosedAt.IsZero() {
		v.ClosedAt = c.ClosedAt.Format(time.RFC3339Nano)
	}
	for _, p := range c.pendingIn {
		v.PendingIn = append(v.PendingIn, p)
	}
	sort.Slice(v.PendingIn, func(i, j int) bool { return v.PendingIn[i].LogSeq < v.PendingIn[j].LogSeq })
	for _, t := range c.Txs {
		v.Txs = append(v.Txs, t)
	}
	sort.Slice(v.Txs, func(i, j int) bool { return v.Txs[i].Updated > v.Txs[j].Updated })
	if v.Calls == nil {
		v.Calls = []*OutCall{}
	}
	return v
}

func (a *App) pushConn(c *Conn) {
	a.hub.broadcast(map[string]any{"t": "conn", "conn": a.connView(c)})
}

// ---------- policies & presets ----------

func (a *App) resolvePolicy(c *Conn, action string) Policy {
	if c.ManualAll {
		p := a.basePolicy(c, action)
		p.Mode = "manual"
		return p
	}
	return a.basePolicy(c, action)
}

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
	return Policy{Mode: "error", ErrorCode: "NotImplemented", ErrorDesc: "Unknown action"}
}

func presetKey(catalog, action, kind string) string { return catalog + "|" + action + "|" + kind }

// presetTemplate returns the template text of a named preset ("" = first catalog preset),
// the preset's display name, and its omit rules.
func (a *App) presetTemplate(catalog, action, kind, name string) (string, string, map[string]string) {
	if name != "" {
		for _, p := range a.cfg.UserPresets[presetKey(catalog, action, kind)] {
			if p.Name == name {
				return p.Payload, p.Name, nil
			}
		}
	}
	if cat := a.catalogs[catalog]; cat != nil {
		if m := cat.byAction[action]; m != nil {
			list := m.ResponsePresets
			if kind == "req" {
				list = m.RequestPresets
			}
			for _, p := range list {
				if name == "" || p.Name == name {
					return prettyJSON(p.Payload), p.Name, p.OmitUnless
				}
			}
			if len(list) > 0 {
				return prettyJSON(list[0].Payload), list[0].Name, list[0].OmitUnless
			}
		}
	}
	return "{}", "", nil
}

// applyOmit removes keys of a reply template whose triggering request field is absent
// (e.g. idTokenInfo is only returned when the request carried an idToken).
func applyOmit(tpl string, omit map[string]string, req json.RawMessage) string {
	if len(omit) == 0 {
		return tpl
	}
	rv, _ := decodeAny(req)
	rm, _ := rv.(map[string]any)
	var obj map[string]json.RawMessage
	if json.Unmarshal([]byte(tpl), &obj) != nil {
		return tpl
	}
	changed := false
	for k, reqField := range omit {
		if _, has := rm[reqField]; !has {
			if _, ok := obj[k]; ok {
				delete(obj, k)
				changed = true
			}
		}
	}
	if !changed {
		return tpl
	}
	b, _ := json.Marshal(obj)
	return prettyJSON(b)
}

func (a *App) ctxFor(c *Conn, req json.RawMessage) *tmplCtx {
	ctx := &tmplCtx{ChargerID: c.ChargerID, LastTx: c.LastTx, LastIdToken: c.LastIdToken,
		Seq: func() int64 { a.tmplSeq++; return a.tmplSeq }}
	if len(req) > 0 {
		ctx.Req, _ = decodeAny(req)
	}
	return ctx
}

// ---------- state tracking from traffic (caller holds a.mu) ----------

func str(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case json.Number:
		return t.String()
	case nil:
		return ""
	}
	return fmt.Sprint(v)
}

func (a *App) track(c *Conn, action string, payload json.RawMessage, fromCharger bool) {
	v, err := decodeAny(payload)
	if err != nil {
		return
	}
	m, _ := v.(map[string]any)
	if m == nil {
		return
	}
	get := func(path string) any { x, _ := walkPath(m, strings.Split(path, ".")); return x }
	setTx := func(id any, ev, tok string) {
		if id == nil || str(id) == "" {
			return
		}
		key := str(id)
		t := c.Txs[key]
		if t == nil {
			t = &TxInfo{ID: id}
			c.Txs[key] = t
		}
		t.LastEvent = ev
		if tok != "" {
			t.IdToken = tok
		}
		t.Updated = nowStr()
		c.LastTx = id
	}
	if !fromCharger {
		// our reply to 1.6 StartTransaction carries the transactionId
		if action == "StartTransaction" {
			setTx(get("transactionId"), "Started (CSMS 分配)", c.LastIdToken)
		}
		return
	}
	switch action {
	case "BootNotification":
		if c.Catalog == "ocpp1.6" {
			c.Boot = strings.TrimSpace(str(get("chargePointVendor")) + " " + str(get("chargePointModel")) + " " + str(get("firmwareVersion")))
		} else {
			c.Boot = strings.TrimSpace(str(get("chargingStation.vendorName")) + " " + str(get("chargingStation.model")) + " " + str(get("chargingStation.firmwareVersion")))
		}
	case "StatusNotification":
		if c.Catalog == "ocpp1.6" {
			k := "connector " + str(get("connectorId"))
			s := str(get("status"))
			if ec := str(get("errorCode")); ec != "" && ec != "NoError" {
				s += " (" + ec + ")"
			}
			c.Connectors[k] = s
		} else {
			c.Connectors["EVSE "+str(get("evseId"))+" / connector "+str(get("connectorId"))] = str(get("connectorStatus"))
		}
	case "Authorize":
		if t := str(get("idToken.idToken")); t != "" {
			c.LastIdToken = t
		} else if t := str(get("idTag")); t != "" {
			c.LastIdToken = t
		}
	case "TransactionEvent":
		tok := str(get("idToken.idToken"))
		if tok != "" {
			c.LastIdToken = tok
		}
		ev := str(get("eventType"))
		if r := str(get("triggerReason")); r != "" {
			ev += " / " + r
		}
		if cs := str(get("transactionInfo.chargingState")); cs != "" {
			ev += " / " + cs
		}
		setTx(get("transactionInfo.transactionId"), ev, tok)
	case "StartTransaction":
		if t := str(get("idTag")); t != "" {
			c.LastIdToken = t
		}
	case "StopTransaction":
		setTx(get("transactionId"), "Stopped / "+str(get("reason")), str(get("idTag")))
	}
}

// ---------- sending ----------

func (a *App) writeFrame(c *Conn, data []byte) error {
	if c.ws == nil {
		return fmt.Errorf("连接不可用")
	}
	c.wmu.Lock()
	defer c.wmu.Unlock()
	_ = c.ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return c.ws.WriteMessage(websocket.TextMessage, data)
}

func (a *App) sendResult(c *Conn, msgID, action string, payload json.RawMessage, rel int64, how string) error {
	frame, _ := json.Marshal([]any{3, msgID, payload})
	if err := a.writeFrame(c, frame); err != nil {
		a.mu.Lock()
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", Note: "发送失败：" + err.Error(), MsgID: msgID, Action: action})
		a.mu.Unlock()
		return err
	}
	a.mu.Lock()
	a.addLog(c, LogEntry{Dir: "out", Kind: "result", MsgID: msgID, Action: action, Payload: payload, Raw: string(frame), Rel: rel, How: how})
	a.track(c, action, payload, false)
	a.pushConn(c)
	a.mu.Unlock()
	return nil
}

func (a *App) sendError(c *Conn, msgID, action, code, desc string, details json.RawMessage, rel int64, how string) error {
	if len(details) == 0 {
		details = json.RawMessage("{}")
	}
	frame, _ := json.Marshal([]any{4, msgID, code, desc, details})
	if err := a.writeFrame(c, frame); err != nil {
		a.mu.Lock()
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", Note: "发送失败：" + err.Error(), MsgID: msgID, Action: action})
		a.mu.Unlock()
		return err
	}
	a.mu.Lock()
	a.addLog(c, LogEntry{Dir: "out", Kind: "error", MsgID: msgID, Action: action, ErrCode: code, ErrDesc: desc, Payload: details, Raw: string(frame), Rel: rel, How: how})
	a.mu.Unlock()
	return nil
}

// ---------- incoming ----------

func (a *App) onText(c *Conn, data []byte) {
	var arr []json.RawMessage
	if err := json.Unmarshal(data, &arr); err != nil || len(arr) < 2 {
		a.mu.Lock()
		a.addLog(c, LogEntry{Dir: "in", Kind: "bad", Raw: string(data), Note: "不是合法的 OCPP-J 消息（应为 JSON 数组）"})
		a.mu.Unlock()
		return
	}
	var typ int
	var id string
	_ = json.Unmarshal(arr[0], &typ)
	_ = json.Unmarshal(arr[1], &id)
	switch typ {
	case 2:
		var action string
		if len(arr) < 4 || json.Unmarshal(arr[2], &action) != nil {
			a.mu.Lock()
			a.addLog(c, LogEntry{Dir: "in", Kind: "bad", MsgID: id, Raw: string(data), Note: "CALL 格式错误：应为 [2, id, action, payload]"})
			a.mu.Unlock()
			return
		}
		a.onCall(c, id, action, arr[3], string(data))
	case 3:
		var payload json.RawMessage
		if len(arr) >= 3 {
			payload = arr[2]
		}
		a.onResponse(c, id, data, payload, "", "")
	case 4:
		var code, desc string
		if len(arr) >= 3 {
			_ = json.Unmarshal(arr[2], &code)
		}
		if len(arr) >= 4 {
			_ = json.Unmarshal(arr[3], &desc)
		}
		var details json.RawMessage
		if len(arr) >= 5 {
			details = arr[4]
		}
		a.onResponse(c, id, data, details, code, desc)
	default:
		a.mu.Lock()
		note := fmt.Sprintf("消息类型 %d", typ)
		if typ == 5 {
			note = "CALLRESULTERROR（OCPP 2.1）"
		} else if typ == 6 {
			note = "SEND（OCPP 2.1，无需回复）"
		}
		var action string
		if typ == 6 && len(arr) >= 3 {
			_ = json.Unmarshal(arr[2], &action)
		}
		a.addLog(c, LogEntry{Dir: "in", Kind: "raw", MsgID: id, Action: action, Raw: string(data), Note: note})
		a.mu.Unlock()
	}
}

func (a *App) onCall(c *Conn, id, action string, payload json.RawMessage, raw string) {
	a.mu.Lock()
	e := a.addLog(c, LogEntry{Dir: "in", Kind: "call", MsgID: id, Action: action, Payload: payload, Raw: raw})
	a.track(c, action, payload, true)
	pol := a.resolvePolicy(c, action)
	tpl, presetName, omit := a.presetTemplate(c.Catalog, action, "res", pol.Preset)
	tpl = applyOmit(tpl, omit, payload)
	ctx := a.ctxFor(c, payload)

	switch pol.Mode {
	case "manual", "delay":
		p := &PendingIn{MsgID: id, Action: action, Payload: payload, ReceivedAt: e.Time, LogSeq: e.Seq,
			Mode: pol.Mode, Suggested: tpl, Preset: presetName}
		if pol.Mode == "delay" {
			d := time.Duration(pol.DelayMs) * time.Millisecond
			p.DueAt = time.Now().Add(d).Format(time.RFC3339Nano)
			p.timer = time.AfterFunc(d, func() { a.firePending(c, id, pol) })
		}
		c.pendingIn[id] = p
		a.pushConn(c)
		a.mu.Unlock()
		return
	case "noreply":
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", MsgID: id, Action: action, Rel: e.Seq, Note: "按回复策略：不回复此消息"})
		a.mu.Unlock()
		return
	case "error":
		a.mu.Unlock()
		code := pol.ErrorCode
		if code == "" {
			code = "NotImplemented"
		}
		_ = a.sendError(c, id, action, code, pol.ErrorDesc, nil, e.Seq, "auto")
		return
	}
	a.mu.Unlock()
	a.replyWithTemplate(c, id, action, tpl, ctx, e.Seq, "auto")
}

func (a *App) firePending(c *Conn, id string, pol Policy) {
	a.mu.Lock()
	p, ok := c.pendingIn[id]
	if !ok {
		a.mu.Unlock()
		return
	}
	delete(c.pendingIn, id)
	tpl := p.Suggested
	ctx := a.ctxFor(c, p.Payload)
	a.pushConn(c)
	a.mu.Unlock()
	a.replyWithTemplate(c, id, p.Action, tpl, ctx, p.LogSeq, "delay")
}

func (a *App) replyWithTemplate(c *Conn, id, action, tpl string, ctx *tmplCtx, rel int64, how string) {
	a.mu.Lock()
	s, err := renderTemplate(tpl, ctx)
	a.mu.Unlock()
	var payload json.RawMessage
	if err == nil {
		payload, err = compactJSON(s)
	}
	if err != nil {
		a.mu.Lock()
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", MsgID: id, Action: action, Rel: rel, Note: "自动回复失败（模板错误）：" + err.Error()})
		a.mu.Unlock()
		return
	}
	_ = a.sendResult(c, id, action, payload, rel, how)
}

func (a *App) onResponse(c *Conn, id string, raw []byte, payload json.RawMessage, code, desc string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	var call *OutCall
	for i := len(c.calls) - 1; i >= 0; i-- {
		if c.calls[i].MsgID == id {
			call = c.calls[i]
			break
		}
	}
	e := LogEntry{Dir: "in", Kind: "result", MsgID: id, Payload: payload, Raw: string(raw)}
	if code != "" || (len(raw) > 0 && strings.HasPrefix(strings.TrimSpace(string(raw)), "[4")) {
		e.Kind = "error"
		e.ErrCode = code
		e.ErrDesc = desc
	}
	if call == nil {
		e.Note = "找不到对应的请求（消息 ID 不匹配）"
	} else {
		e.Action = call.Action
		e.Rel = call.LogSeq
		if call.Status == "timeout" {
			e.Note = "超时后才收到的应答"
			call.Status = "late-" + e.Kind
		} else {
			call.Status = e.Kind
		}
	}
	le := a.addLog(c, e)
	if call != nil {
		call.RespSeq = le.Seq
		if e.Kind == "result" {
			a.track(c, call.Action+"Response", payload, true)
		}
		a.pushConn(c)
	}
}

// ---------- actions from the UI ----------

func (a *App) getConn(id string) (*Conn, error) {
	c := a.conns[id]
	if c == nil {
		return nil, fmt.Errorf("连接不存在")
	}
	return c, nil
}

type ReplyReq struct {
	MsgID     string `json:"msgId"`
	Kind      string `json:"kind"` // result | error | drop
	Payload   string `json:"payload"`
	ErrorCode string `json:"errorCode"`
	ErrorDesc string `json:"errorDesc"`
	Details   string `json:"details"`
}

func (a *App) reply(connID string, r ReplyReq) error {
	a.mu.Lock()
	c, err := a.getConn(connID)
	if err != nil {
		a.mu.Unlock()
		return err
	}
	var action string
	var req json.RawMessage
	var rel int64
	if p, ok := c.pendingIn[r.MsgID]; ok {
		action, req, rel = p.Action, p.Payload, p.LogSeq
	} else {
		for i := len(c.log) - 1; i >= 0; i-- {
			if c.log[i].Dir == "in" && c.log[i].Kind == "call" && c.log[i].MsgID == r.MsgID {
				action, req, rel = c.log[i].Action, c.log[i].Payload, c.log[i].Seq
				break
			}
		}
	}
	if r.Kind == "drop" {
		if p, ok := c.pendingIn[r.MsgID]; ok {
			if p.timer != nil {
				p.timer.Stop()
			}
			delete(c.pendingIn, r.MsgID)
			a.addLog(c, LogEntry{Dir: "sys", Kind: "note", MsgID: r.MsgID, Action: action, Rel: rel, Note: "已选择不回复此消息"})
			a.pushConn(c)
		}
		a.mu.Unlock()
		return nil
	}
	if c.State != "open" {
		a.mu.Unlock()
		return fmt.Errorf("连接已关闭")
	}
	ctx := a.ctxFor(c, req)
	var payload json.RawMessage
	if r.Kind == "error" {
		if strings.TrimSpace(r.Details) == "" {
			r.Details = "{}"
		}
		s, err := renderTemplate(r.Details, ctx)
		if err == nil {
			payload, err = compactJSON(s)
		}
		if err != nil {
			a.mu.Unlock()
			return fmt.Errorf("errorDetails: %v", err)
		}
	} else {
		s, err := renderTemplate(r.Payload, ctx)
		if err == nil {
			payload, err = compactJSON(s)
		}
		if err != nil {
			a.mu.Unlock()
			return err
		}
	}
	if p, ok := c.pendingIn[r.MsgID]; ok {
		if p.timer != nil {
			p.timer.Stop()
		}
		delete(c.pendingIn, r.MsgID)
		a.pushConn(c)
	}
	a.mu.Unlock()
	if r.Kind == "error" {
		return a.sendError(c, r.MsgID, action, r.ErrorCode, r.ErrorDesc, payload, rel, "manual")
	}
	return a.sendResult(c, r.MsgID, action, payload, rel, "manual")
}

type CallReq struct {
	Action  string `json:"action"`
	Payload string `json:"payload"`
	MsgID   string `json:"msgId"`
	DelayMs int    `json:"delayMs"`
}

func (a *App) call(connID string, r CallReq) error {
	a.mu.Lock()
	c, err := a.getConn(connID)
	if err != nil {
		a.mu.Unlock()
		return err
	}
	if c.State != "open" {
		a.mu.Unlock()
		return fmt.Errorf("连接已关闭")
	}
	r.Action = strings.TrimSpace(r.Action)
	if r.Action == "" {
		a.mu.Unlock()
		return fmt.Errorf("请填写 Action")
	}
	if r.DelayMs > 0 {
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", Action: r.Action, Note: fmt.Sprintf("已计划在 %.1f 秒后发送 %s", float64(r.DelayMs)/1000, r.Action)})
		a.mu.Unlock()
		d := r.DelayMs
		r.DelayMs = 0
		time.AfterFunc(time.Duration(d)*time.Millisecond, func() {
			if err := a.call(connID, r); err != nil {
				a.mu.Lock()
				if c2 := a.conns[connID]; c2 != nil {
					a.addLog(c2, LogEntry{Dir: "sys", Kind: "note", Action: r.Action, Note: "计划发送失败：" + err.Error()})
				}
				a.mu.Unlock()
			}
		})
		return nil
	}
	s, err := renderTemplate(r.Payload, a.ctxFor(c, nil))
	var payload json.RawMessage
	if err == nil {
		payload, err = compactJSON(s)
	}
	if err != nil {
		a.mu.Unlock()
		return err
	}
	id := strings.TrimSpace(r.MsgID)
	if id == "" {
		id = newUUID()
	}
	timeout := time.Duration(a.cfg.CallTimeoutSec) * time.Second
	a.mu.Unlock()

	frame, _ := json.Marshal([]any{2, id, r.Action, payload})
	if err := a.writeFrame(c, frame); err != nil {
		return err
	}
	a.mu.Lock()
	e := a.addLog(c, LogEntry{Dir: "out", Kind: "call", MsgID: id, Action: r.Action, Payload: payload, Raw: string(frame), How: "manual"})
	call := &OutCall{MsgID: id, Action: r.Action, Payload: payload, SentAt: e.Time, Status: "waiting", LogSeq: e.Seq, sentAt: time.Now()}
	c.calls = append(c.calls, call)
	if len(c.calls) > 100 {
		c.calls = c.calls[len(c.calls)-100:]
	}
	a.pushConn(c)
	a.mu.Unlock()
	time.AfterFunc(timeout, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		if call.Status == "waiting" {
			call.Status = "timeout"
			a.addLog(c, LogEntry{Dir: "sys", Kind: "note", MsgID: id, Action: r.Action, Rel: call.LogSeq,
				Note: fmt.Sprintf("%s 在 %d 秒内没有收到应答", r.Action, int(timeout.Seconds()))})
			a.pushConn(c)
		}
	})
	return nil
}

func (a *App) sendRaw(connID, text string) error {
	a.mu.Lock()
	c, err := a.getConn(connID)
	if err == nil && c.State != "open" {
		err = fmt.Errorf("连接已关闭")
	}
	var ctx *tmplCtx
	if err == nil {
		ctx = a.ctxFor(c, nil)
		if s, e2 := renderTemplate(text, ctx); e2 == nil {
			text = s
		}
	}
	a.mu.Unlock()
	if err != nil {
		return err
	}
	if err := a.writeFrame(c, []byte(text)); err != nil {
		return err
	}
	a.mu.Lock()
	e := LogEntry{Dir: "out", Kind: "raw", Raw: text, How: "manual", Note: "原始帧"}
	var arr []json.RawMessage
	if json.Unmarshal([]byte(text), &arr) == nil && len(arr) >= 3 {
		var typ int
		_ = json.Unmarshal(arr[0], &typ)
		_ = json.Unmarshal(arr[1], &e.MsgID)
		if typ == 2 && len(arr) >= 4 {
			_ = json.Unmarshal(arr[2], &e.Action)
			e.Kind, e.Payload = "call", arr[3]
			call := &OutCall{MsgID: e.MsgID, Action: e.Action, Payload: arr[3], Status: "waiting", sentAt: time.Now()}
			le := a.addLog(c, e)
			call.LogSeq, call.SentAt = le.Seq, le.Time
			c.calls = append(c.calls, call)
			a.pushConn(c)
			a.mu.Unlock()
			return nil
		}
	}
	a.addLog(c, e)
	a.mu.Unlock()
	return nil
}

type CloseReq struct {
	Code   int    `json:"code"`
	Reason string `json:"reason"`
	Abrupt bool   `json:"abrupt"`
}

func (a *App) closeConn(connID string, r CloseReq) error {
	a.mu.Lock()
	c, err := a.getConn(connID)
	if err != nil {
		a.mu.Unlock()
		return err
	}
	if c.State == "closed" || c.ws == nil {
		a.mu.Unlock()
		return fmt.Errorf("连接已关闭")
	}
	if r.Abrupt {
		c.abrupt = true
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", Note: "直接断开 TCP（不发送 WebSocket Close 帧）"})
		a.mu.Unlock()
		return c.ws.NetConn().Close()
	}
	if r.Code == 0 {
		r.Code = websocket.CloseNormalClosure
	}
	c.State = "closing"
	a.addLog(c, LogEntry{Dir: "out", Kind: "close", Note: fmt.Sprintf("发送 Close 帧：code=%d reason=%q", r.Code, r.Reason)})
	a.pushConn(c)
	ws := c.ws
	c.closeTimer = time.AfterFunc(5*time.Second, func() { _ = ws.NetConn().Close() })
	a.mu.Unlock()
	return ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(r.Code, r.Reason), time.Now().Add(5*time.Second))
}

func (a *App) ping(connID, data string) error {
	a.mu.Lock()
	c, err := a.getConn(connID)
	if err == nil && (c.State == "closed" || c.ws == nil) {
		err = fmt.Errorf("连接已关闭")
	}
	a.mu.Unlock()
	if err != nil {
		return err
	}
	if err := c.ws.WriteControl(websocket.PingMessage, []byte(data), time.Now().Add(5*time.Second)); err != nil {
		return err
	}
	a.mu.Lock()
	a.addLog(c, LogEntry{Dir: "out", Kind: "ping", Raw: data})
	a.mu.Unlock()
	return nil
}

type ConnSettings struct {
	AutoPong  *bool   `json:"autoPong"`
	ManualAll *bool   `json:"manualAll"`
	Catalog   *string `json:"catalog"`
}

func (a *App) connSettings(connID string, s ConnSettings) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, err := a.getConn(connID)
	if err != nil {
		return err
	}
	if s.AutoPong != nil {
		c.AutoPong = *s.AutoPong
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", Note: fmt.Sprintf("自动回应 Ping：%v", c.AutoPong)})
	}
	if s.ManualAll != nil {
		c.ManualAll = *s.ManualAll
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", Note: fmt.Sprintf("全部消息手动回复：%v", c.ManualAll)})
	}
	if s.Catalog != nil && a.catalogs[*s.Catalog] != nil {
		c.Catalog = *s.Catalog
		a.addLog(c, LogEntry{Dir: "sys", Kind: "note", Note: "消息目录切换为 " + c.Catalog})
	}
	a.pushConn(c)
	return nil
}

type PolicyReq struct {
	Action string  `json:"action"`
	Policy *Policy `json:"policy"` // nil = remove override
}

func (a *App) setPolicy(connID string, r PolicyReq) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, err := a.getConn(connID)
	if err != nil {
		return err
	}
	if r.Policy == nil {
		delete(c.Policies, r.Action)
	} else {
		c.Policies[r.Action] = *r.Policy
	}
	a.pushConn(c)
	return nil
}

// saveDefaultPolicies stores a connection's policies as the default for new connections.
func (a *App) saveDefaultPolicies(connID string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, err := a.getConn(connID)
	if err != nil {
		return err
	}
	m := map[string]Policy{}
	for k, v := range c.Policies {
		m[k] = v
	}
	a.cfg.DefaultPolicies[c.Catalog] = m
	if err := saveConfig(a.cfgPath, a.cfg); err != nil {
		return err
	}
	a.hub.broadcast(map[string]any{"t": "config", "config": a.cfg})
	return nil
}

func (a *App) clearDefaultPolicies(catalog string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.cfg.DefaultPolicies, catalog)
	if err := saveConfig(a.cfgPath, a.cfg); err != nil {
		return err
	}
	a.hub.broadcast(map[string]any{"t": "config", "config": a.cfg})
	return nil
}

type PresetReq struct {
	Catalog string `json:"catalog"`
	Action  string `json:"action"`
	Kind    string `json:"kind"` // req | res
	Name    string `json:"name"`
	Payload string `json:"payload"`
	Delete  bool   `json:"delete"`
}

func (a *App) savePreset(r PresetReq) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	r.Name = strings.TrimSpace(r.Name)
	if r.Name == "" || r.Action == "" {
		return fmt.Errorf("请填写预设名称")
	}
	key := presetKey(r.Catalog, r.Action, r.Kind)
	list := a.cfg.UserPresets[key]
	out := list[:0:0]
	for _, p := range list {
		if p.Name != r.Name {
			out = append(out, p)
		}
	}
	if !r.Delete {
		probe := phBare.ReplaceAllString(phQuoted.ReplaceAllString(r.Payload, "0"), "0")
		if _, err := compactJSON(probe); err != nil {
			return err
		}
		out = append(out, Preset{Name: r.Name, Payload: r.Payload})
	}
	if len(out) == 0 {
		delete(a.cfg.UserPresets, key)
	} else {
		a.cfg.UserPresets[key] = out
	}
	if err := saveConfig(a.cfgPath, a.cfg); err != nil {
		return err
	}
	a.hub.broadcast(map[string]any{"t": "config", "config": a.cfg})
	return nil
}

func (a *App) removeConn(connID string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, err := a.getConn(connID)
	if err != nil {
		return err
	}
	if c.State != "closed" {
		return fmt.Errorf("只能移除已关闭的连接")
	}
	delete(a.conns, connID)
	for i, id := range a.order {
		if id == connID {
			a.order = append(a.order[:i], a.order[i+1:]...)
			break
		}
	}
	a.hub.broadcast(map[string]any{"t": "connrm", "id": connID})
	return nil
}

func (a *App) clearLog(connID string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	c, err := a.getConn(connID)
	if err != nil {
		return err
	}
	c.log = nil
	a.hub.broadcast(map[string]any{"t": "logclear", "conn": connID})
	return nil
}

var unsafeName = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

func safeName(s string) string {
	s = unsafeName.ReplaceAllString(s, "_")
	if s == "" {
		s = "unknown"
	}
	if len(s) > 60 {
		s = s[:60]
	}
	return s
}
