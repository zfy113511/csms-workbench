package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

//go:embed web
var webFS embed.FS

// ---------- UI event hub ----------

type uiClient struct {
	ch chan []byte
}

type Hub struct {
	mu      sync.Mutex
	clients map[*uiClient]bool
}

func newHub() *Hub { return &Hub{clients: map[*uiClient]bool{}} }

func (h *Hub) add() *uiClient {
	c := &uiClient{ch: make(chan []byte, 8192)}
	h.mu.Lock()
	h.clients[c] = true
	h.mu.Unlock()
	return c
}

func (h *Hub) remove(c *uiClient) {
	h.mu.Lock()
	if h.clients[c] {
		delete(h.clients, c)
		close(c.ch)
	}
	h.mu.Unlock()
}

func (h *Hub) broadcast(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for c := range h.clients {
		select {
		case c.ch <- b:
		default: // slow client: drop it, the page reconnects and resyncs
			delete(h.clients, c)
			close(c.ch)
		}
	}
}

// ---------- HTTP API ----------

func (a *App) routes() http.Handler {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(webFS, "web")
	static := http.FileServer(http.FS(sub))
	if a.webDir != "" { // development: serve UI files from disk
		static = http.FileServer(http.Dir(a.webDir))
	}
	mux.Handle("/", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-cache")
		static.ServeHTTP(w, r)
	}))

	mux.HandleFunc("GET /api/events", a.handleEvents)
	reqLang := func(r *http.Request) string {
		if l := r.URL.Query().Get("lang"); validLang(l) {
			return l
		}
		return getLang()
	}
	mux.HandleFunc("GET /api/catalog/{name}", func(w http.ResponseWriter, r *http.Request) {
		b, ok := a.catalogRaw[r.PathValue("name")]
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(translateCatalog(b, reqLang(r)))
	})
	mux.HandleFunc("GET /api/guide", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		b := a.guideRaw
		if l := reqLang(r); l != "zh" {
			if gb, err := catalogFS.ReadFile("catalog/guide." + l + ".json"); err == nil {
				b = gb
			}
		}
		_, _ = w.Write(b)
	})
	mux.HandleFunc("GET /api/scenarios", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(translateSets(a.scenariosRaw, reqLang(r)))
	})
	mux.HandleFunc("GET /api/i18n/{lang}", func(w http.ResponseWriter, r *http.Request) {
		d := dicts[r.PathValue("lang")]
		if d == nil {
			d = map[string]string{}
		}
		writeJSON(w, d)
	})
	mux.HandleFunc("GET /api/lang", func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		l := a.cfg.Lang
		a.mu.Unlock()
		writeJSON(w, map[string]string{"lang": l})
	})
	mux.HandleFunc("POST /api/lang", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Lang string `json:"lang"`
		}
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		if !validLang(body.Lang) {
			result(w, fmt.Errorf("unknown language %q", body.Lang))
			return
		}
		a.mu.Lock()
		a.cfg.Lang = body.Lang
		setLang(body.Lang)
		err := saveConfig(a.cfgPath, a.cfg)
		a.hub.broadcast(map[string]any{"t": "config", "config": a.cfg})
		a.mu.Unlock()
		result(w, err)
	})
	mux.HandleFunc("GET /api/interfaces", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, localIPv4s())
	})
	mux.HandleFunc("GET /api/cert", func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		p := a.cfg.CertFile
		if p == "" {
			p = filepath.Join(a.dataDir, "certs", "csms-selfsigned.crt")
		}
		a.mu.Unlock()
		b, err := os.ReadFile(p)
		if err != nil {
			http.Error(w, T("证书还不存在：请先在设置里开启 TLS 并启动服务"), 404)
			return
		}
		w.Header().Set("Content-Disposition", `attachment; filename="`+filepath.Base(p)+`"`)
		_, _ = w.Write(b)
	})

	mux.HandleFunc("POST /api/server/start", func(w http.ResponseWriter, r *http.Request) {
		result(w, a.startListener())
	})
	mux.HandleFunc("POST /api/server/stop", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			CloseConns bool `json:"closeConns"`
		}
		_ = readJSON(r, &body)
		a.stopListener(body.CloseConns)
		result(w, nil)
	})
	mux.HandleFunc("POST /api/config", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Config  Config `json:"config"`
			Restart bool   `json:"restart"`
		}
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		a.mu.Lock()
		// policies and presets are managed elsewhere; keep them
		body.Config.DefaultPolicies = a.cfg.DefaultPolicies
		body.Config.UserPresets = a.cfg.UserPresets
		body.Config.PolicySets = a.cfg.PolicySets
		body.Config.Lang = a.cfg.Lang
		body.Config.normalize()
		a.cfg = body.Config
		err := saveConfig(a.cfgPath, a.cfg)
		running := a.listener != nil
		a.hub.broadcast(map[string]any{"t": "config", "config": a.cfg})
		a.sysLog("info", "设置已保存")
		a.mu.Unlock()
		if err != nil {
			result(w, err)
			return
		}
		if body.Restart && running {
			a.stopListener(false)
			result(w, a.startListener())
			return
		}
		result(w, nil)
	})
	mux.HandleFunc("POST /api/handshake/{id}", func(w http.ResponseWriter, r *http.Request) {
		var d HandshakeDecision
		if err := readJSON(r, &d); err != nil {
			result(w, err)
			return
		}
		result(w, a.decideHandshake(r.PathValue("id"), d))
	})
	mux.HandleFunc("POST /api/conn/{id}/reply", func(w http.ResponseWriter, r *http.Request) {
		var body ReplyReq
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.reply(r.PathValue("id"), body))
	})
	mux.HandleFunc("POST /api/conn/{id}/call", func(w http.ResponseWriter, r *http.Request) {
		var body CallReq
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.call(r.PathValue("id"), body))
	})
	mux.HandleFunc("POST /api/conn/{id}/raw", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Text string `json:"text"`
		}
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.sendRaw(r.PathValue("id"), body.Text))
	})
	mux.HandleFunc("POST /api/conn/{id}/close", func(w http.ResponseWriter, r *http.Request) {
		var body CloseReq
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.closeConn(r.PathValue("id"), body))
	})
	mux.HandleFunc("POST /api/conn/{id}/ping", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Data string `json:"data"`
		}
		_ = readJSON(r, &body)
		result(w, a.ping(r.PathValue("id"), body.Data))
	})
	mux.HandleFunc("POST /api/conn/{id}/settings", func(w http.ResponseWriter, r *http.Request) {
		var body ConnSettings
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.connSettings(r.PathValue("id"), body))
	})
	mux.HandleFunc("POST /api/conn/{id}/policy", func(w http.ResponseWriter, r *http.Request) {
		var body PolicyReq
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.setPolicy(r.PathValue("id"), body))
	})
	mux.HandleFunc("POST /api/conn/{id}/policyset", func(w http.ResponseWriter, r *http.Request) {
		var body ApplySetReq
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.applyPolicySet(r.PathValue("id"), body))
	})
	mux.HandleFunc("POST /api/policysets", func(w http.ResponseWriter, r *http.Request) {
		var body SaveSetReq
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.savePolicySet(body))
	})
	mux.HandleFunc("POST /api/conn/{id}/policy-default", func(w http.ResponseWriter, r *http.Request) {
		result(w, a.saveDefaultPolicies(r.PathValue("id")))
	})
	mux.HandleFunc("POST /api/policy-default/clear", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Catalog string `json:"catalog"`
		}
		_ = readJSON(r, &body)
		result(w, a.clearDefaultPolicies(body.Catalog))
	})
	mux.HandleFunc("POST /api/conn/{id}/clearlog", func(w http.ResponseWriter, r *http.Request) {
		result(w, a.clearLog(r.PathValue("id")))
	})
	mux.HandleFunc("POST /api/conn/{id}/remove", func(w http.ResponseWriter, r *http.Request) {
		result(w, a.removeConn(r.PathValue("id")))
	})
	mux.HandleFunc("POST /api/presets", func(w http.ResponseWriter, r *http.Request) {
		var body PresetReq
		if err := readJSON(r, &body); err != nil {
			result(w, err)
			return
		}
		result(w, a.savePreset(body))
	})
	mux.HandleFunc("GET /api/conn/{id}/export", a.handleExport)
	mux.HandleFunc("POST /api/clientlog", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Msg string `json:"msg"`
		}
		_ = readJSON(r, &body)
		if len(body.Msg) > 2000 {
			body.Msg = body.Msg[:2000]
		}
		log.Printf(T("界面错误：%s"), body.Msg)
		a.mu.Lock()
		a.sysLog("error", "界面脚本错误：%s", body.Msg)
		a.mu.Unlock()
		result(w, nil)
	})
	mux.HandleFunc("GET /api/conns", func(w http.ResponseWriter, r *http.Request) {
		a.mu.Lock()
		out := []ConnView{}
		for _, id := range a.order {
			out = append(out, a.connView(a.conns[id]))
		}
		a.mu.Unlock()
		writeJSON(w, out)
	})
	return mux
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func result(w http.ResponseWriter, err error) {
	if err != nil {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(400)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": err.Error()})
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

func readJSON(r *http.Request, v any) error {
	b, err := io.ReadAll(io.LimitReader(r.Body, 32<<20))
	if err != nil {
		return err
	}
	if len(strings.TrimSpace(string(b))) == 0 {
		return nil
	}
	if err := json.Unmarshal(b, v); err != nil {
		return tErr("请求格式错误：%v", err)
	}
	return nil
}

var uiUpgrader = websocket.Upgrader{CheckOrigin: func(r *http.Request) bool {
	o := r.Header.Get("Origin")
	return o == "" || strings.Contains(o, r.Host)
}}

func (a *App) handleEvents(w http.ResponseWriter, r *http.Request) {
	ws, err := uiUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()

	a.mu.Lock()
	conns := []ConnView{}
	logs := map[string][]LogEntry{}
	for _, id := range a.order {
		c := a.conns[id]
		conns = append(conns, a.connView(c))
		l := c.log
		if len(l) > 3000 {
			l = l[len(l)-3000:]
		}
		logs[id] = append([]LogEntry(nil), l...)
	}
	hs := []*PendingHandshake{}
	for _, h := range a.handshakes {
		hs = append(hs, h)
	}
	snap, _ := json.Marshal(map[string]any{
		"t": "snapshot", "config": a.cfg, "server": a.serverView(), "conns": conns, "logs": logs,
		"handshakes": hs, "sys": a.sys, "dataDir": a.dataDir, "version": appVersion,
	})
	client := a.hub.add() // registered under a.mu, so no event is missed or duplicated
	a.mu.Unlock()
	defer a.hub.remove(client)

	if err := ws.WriteMessage(websocket.TextMessage, snap); err != nil {
		return
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}()
	ticker := time.NewTicker(25 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case b, ok := <-client.ch:
			if !ok {
				return
			}
			_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := ws.WriteMessage(websocket.TextMessage, b); err != nil {
				return
			}
		case <-ticker.C:
			_ = ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second))
		case <-done:
			return
		}
	}
}

func (a *App) handleExport(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	c := a.conns[r.PathValue("id")]
	if c == nil {
		a.mu.Unlock()
		http.NotFound(w, r)
		return
	}
	log := append([]LogEntry(nil), c.log...)
	name := fmt.Sprintf("%s_%s_%s", safeName(c.ChargerID), c.ID, time.Now().Format("20060102_150405"))
	a.mu.Unlock()

	if r.URL.Query().Get("fmt") == "json" {
		w.Header().Set("Content-Disposition", `attachment; filename="`+name+`.json"`)
		w.Header().Set("Content-Type", "application/json")
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		_ = enc.Encode(log)
		return
	}
	w.Header().Set("Content-Disposition", `attachment; filename="`+name+`.txt"`)
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	arrow := map[string]string{"in": T("充电桩 → CSMS"), "out": T("CSMS → 充电桩"), "sys": T("系统")}
	for _, e := range log {
		t, _ := time.Parse(time.RFC3339Nano, e.Time)
		fmt.Fprintf(w, "[%s] %s  %s", t.Format("2006-01-02 15:04:05.000"), arrow[e.Dir], strings.ToUpper(e.Kind))
		if e.Action != "" {
			fmt.Fprintf(w, "  %s", e.Action)
		}
		if e.MsgID != "" {
			fmt.Fprintf(w, "  id=%s", e.MsgID)
		}
		if e.ErrCode != "" {
			fmt.Fprintf(w, "  %s %q", e.ErrCode, e.ErrDesc)
		}
		if e.Note != "" {
			fmt.Fprintf(w, "  // %s", e.Note)
		}
		fmt.Fprintln(w)
		if e.Raw != "" {
			fmt.Fprintf(w, "    %s\n", e.Raw)
		}
	}
}
