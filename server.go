package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

type ocppListener struct {
	srv  *http.Server
	addr string
	tls  bool
}

type HandshakeDecision struct {
	Accept      bool   `json:"accept"`
	Subprotocol string `json:"subprotocol"` // "" = automatic, "__none__" = send no header
	Status      int    `json:"status"`
	Reason      string `json:"reason"`
}

type PendingHandshake struct {
	ID         string        `json:"id"`
	ChargerID  string        `json:"chargerId"`
	At         string        `json:"at"`
	Info       HandshakeInfo `json:"info"`
	SuggestSub string        `json:"suggestSub"`
	DeadlineAt string        `json:"deadlineAt"`
	decision   chan HandshakeDecision
}

type ServerView struct {
	Listening bool     `json:"listening"`
	Addr      string   `json:"addr"`
	TLS       bool     `json:"tls"`
	Error     string   `json:"error,omitempty"`
	URLs      []string `json:"urls"`
}

func localIPv4s() []string {
	var out []string
	ifs, _ := net.Interfaces()
	for _, ifc := range ifs {
		if ifc.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, _ := ifc.Addrs()
		for _, ad := range addrs {
			if ipn, ok := ad.(*net.IPNet); ok {
				if ip4 := ipn.IP.To4(); ip4 != nil {
					out = append(out, ip4.String())
				}
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		// loopback last
		li, lj := strings.HasPrefix(out[i], "127."), strings.HasPrefix(out[j], "127.")
		if li != lj {
			return !li
		}
		return out[i] < out[j]
	})
	return out
}

// caller holds a.mu
func (a *App) serverView() ServerView {
	v := ServerView{Error: a.listenErr, URLs: []string{}}
	if a.listener != nil {
		v.Listening = true
		v.Addr = a.listener.addr
		v.TLS = a.listener.tls
		scheme := "ws"
		if v.TLS {
			scheme = "wss"
		}
		path := a.cfg.PathHint
		if path == "" {
			path = "/"
		}
		if !strings.HasPrefix(path, "/") {
			path = "/" + path
		}
		if !strings.HasSuffix(path, "/") {
			path += "/"
		}
		ips := []string{a.cfg.ListenIP}
		if a.cfg.ListenIP == "0.0.0.0" || a.cfg.ListenIP == "" {
			ips = localIPv4s()
		}
		for _, ip := range ips {
			v.URLs = append(v.URLs, fmt.Sprintf("%s://%s:%d%s", scheme, ip, a.cfg.Port, path)+T("<充电桩ID>"))
		}
	}
	return v
}

func (a *App) pushServer() {
	a.hub.broadcast(map[string]any{"t": "server", "server": a.serverView()})
}

func (a *App) startListener() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.listener != nil {
		return tErr("服务已在运行")
	}
	addr := net.JoinHostPort(a.cfg.ListenIP, fmt.Sprint(a.cfg.Port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		a.listenErr = T("无法监听 %s：%v", addr, err)
		a.sysLog("error", "%s", a.listenErr)
		a.pushServer()
		return errors.New(a.listenErr)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", a.handleOCPP)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 30 * time.Second}
	l := &ocppListener{srv: srv, addr: addr, tls: a.cfg.TLS}
	if a.cfg.TLS {
		cert, err := a.loadOrCreateCert()
		if err != nil {
			ln.Close()
			a.listenErr = T("TLS 证书错误：%v", err)
			a.sysLog("error", "%s", a.listenErr)
			a.pushServer()
			return errors.New(a.listenErr)
		}
		tc := &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
		if a.cfg.RequestClientCert {
			tc.ClientAuth = tls.RequestClientCert
		}
		ln = tls.NewListener(ln, tc)
	}
	a.listener = l
	a.listenErr = ""
	go func() {
		err := srv.Serve(ln)
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			a.mu.Lock()
			a.listenErr = err.Error()
			a.listener = nil
			a.sysLog("error", "监听中断：%v", err)
			a.pushServer()
			a.mu.Unlock()
		}
	}()
	scheme := "ws"
	if a.cfg.TLS {
		scheme = "wss"
	}
	a.sysLog("info", "OCPP 服务已启动：%s://%s", scheme, addr)
	a.pushServer()
	return nil
}

func (a *App) stopListener(closeConns bool) {
	a.mu.Lock()
	l := a.listener
	a.listener = nil
	var open []*Conn
	if closeConns {
		for _, c := range a.conns {
			if c.State != "closed" && c.ws != nil {
				open = append(open, c)
			}
		}
	}
	for _, h := range a.handshakes {
		select {
		case h.decision <- HandshakeDecision{Accept: false, Status: 503, Reason: "server stopped"}:
		default:
		}
	}
	if l != nil {
		a.sysLog("info", "OCPP 服务已停止")
	}
	a.pushServer()
	a.mu.Unlock()
	if l != nil {
		_ = l.srv.Close()
	}
	for _, c := range open {
		_ = a.closeConn(c.ID, CloseReq{Code: websocket.CloseGoingAway, Reason: "server stopped"})
	}
}

func (a *App) loadOrCreateCert() (tls.Certificate, error) {
	if a.cfg.CertFile != "" && a.cfg.KeyFile != "" {
		return tls.LoadX509KeyPair(a.cfg.CertFile, a.cfg.KeyFile)
	}
	dir := filepath.Join(a.dataDir, "certs")
	cf, kf := filepath.Join(dir, "csms-selfsigned.crt"), filepath.Join(dir, "csms-selfsigned.key")
	if c, err := tls.LoadX509KeyPair(cf, kf); err == nil {
		return c, nil
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, _ := rand.Int(rand.Reader, big.NewInt(1<<62))
	tpl := &x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "CSMS Workbench", Organization: []string{"CSMS Workbench (self-signed)"}},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().AddDate(10, 0, 0),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		IsCA:                  true,
		DNSNames:              []string{"localhost"},
	}
	for _, ip := range localIPv4s() {
		tpl.IPAddresses = append(tpl.IPAddresses, net.ParseIP(ip))
	}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	kb, _ := x509.MarshalECPrivateKey(key)
	_ = os.MkdirAll(dir, 0o755)
	_ = os.WriteFile(cf, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o644)
	_ = os.WriteFile(kf, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: kb}), 0o600)
	a.sysLog("info", "已生成自签名证书：%s（包含本机所有 IPv4 地址）", cf)
	return tls.LoadX509KeyPair(cf, kf)
}

func chargerIDFromPath(p string) string {
	parts := strings.Split(strings.Trim(p, "/"), "/")
	last := parts[len(parts)-1]
	if u, err := url.PathUnescape(last); err == nil {
		last = u
	}
	return last
}

func parseBasicAuth(h string) (user, pass string, ok bool) {
	const prefix = "Basic "
	if len(h) < len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return "", "", false
	}
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(h[len(prefix):]))
	if err != nil {
		return "", "", false
	}
	s := string(b)
	i := strings.IndexByte(s, ':')
	if i < 0 {
		return s, "", true
	}
	return s[:i], s[i+1:], true
}

// caller holds a.mu
func (a *App) checkAuth(chargerID string, info *HandshakeInfo) bool {
	if a.cfg.AuthMode != "check" {
		if info.HasAuth {
			info.AuthResult = T("未检查（认证检查已关闭）")
		} else {
			info.AuthResult = T("未携带 Basic Auth（认证检查已关闭）")
		}
		return true
	}
	if !info.HasAuth {
		info.AuthResult = T("失败：未携带 Authorization 头")
		return false
	}
	want, found := "", false
	for _, e := range a.cfg.AuthPasswords {
		if e.ChargerID == chargerID {
			want, found = e.Password, true
			break
		}
	}
	if !found {
		for _, e := range a.cfg.AuthPasswords {
			if e.ChargerID == "*" {
				want, found = e.Password, true
				break
			}
		}
	}
	if !found {
		info.AuthResult = T("失败：没有为该充电桩 ID 配置密码")
		return false
	}
	if a.cfg.AuthCheckUser && info.AuthUser != chargerID {
		info.AuthResult = T("失败：用户名 %q 与充电桩 ID 不一致", info.AuthUser)
		return false
	}
	if info.AuthPass != want {
		info.AuthResult = T("失败：密码不正确")
		return false
	}
	info.AuthResult = T("通过")
	return true
}

// caller holds a.mu
func (a *App) autoSubprotocol(offered []string) string {
	has := func(p string) bool {
		for _, o := range offered {
			if o == p {
				return true
			}
		}
		return false
	}
	switch a.cfg.SubprotocolMode {
	case "auto":
		for _, p := range a.cfg.PreferredProtocols {
			if has(p) {
				return p
			}
		}
		return "__none__"
	case "client-first":
		if len(offered) > 0 {
			return offered[0]
		}
		return "__none__"
	case "none":
		return "__none__"
	default:
		return a.cfg.SubprotocolMode // forced value, even if not offered
	}
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  64 * 1024,
	WriteBufferSize: 64 * 1024,
	CheckOrigin:     func(*http.Request) bool { return true },
}

func (a *App) handleOCPP(w http.ResponseWriter, r *http.Request) {
	remote := r.RemoteAddr
	if !websocket.IsWebSocketUpgrade(r) {
		a.mu.Lock()
		a.sysLog("warn", "收到非 WebSocket 请求：%s %s 来自 %s", r.Method, r.URL.Path, remote)
		a.mu.Unlock()
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprintln(w, "CSMS Workbench: this endpoint expects an OCPP WebSocket connection (ws://host:port/<path>/<chargerId>).")
		return
	}
	chargerID := chargerIDFromPath(r.URL.Path)
	info := HandshakeInfo{Path: r.URL.RequestURI(), Remote: remote, Offered: websocket.Subprotocols(r), Headers: map[string][]string{}}
	if info.Offered == nil {
		info.Offered = []string{}
	}
	for k, v := range r.Header {
		info.Headers[k] = v
	}
	if u, p, ok := parseBasicAuth(r.Header.Get("Authorization")); ok {
		info.HasAuth, info.AuthUser, info.AuthPass = true, u, p
	}
	if r.TLS != nil {
		info.TLS = true
		if len(r.TLS.PeerCertificates) > 0 {
			cc := r.TLS.PeerCertificates[0]
			info.ClientCert = T("Subject: %s | Issuer: %s | 有效期至 %s", cc.Subject, cc.Issuer, cc.NotAfter.Format("2006-01-02"))
		}
	}

	a.mu.Lock()
	authOK := a.checkAuth(chargerID, &info)
	mode := a.cfg.HandshakeMode
	suggest := a.autoSubprotocol(info.Offered)
	var dec HandshakeDecision
	switch mode {
	case "reject":
		dec = HandshakeDecision{Accept: false, Status: a.cfg.RejectStatus, Reason: T("拒绝所有连接（设置）")}
		a.mu.Unlock()
	case "manual":
		a.nextHS++
		timeout := time.Duration(a.cfg.HandshakeTimeoutSec) * time.Second
		h := &PendingHandshake{ID: fmt.Sprintf("h%d", a.nextHS), ChargerID: chargerID, At: nowStr(), Info: info,
			SuggestSub: suggest, DeadlineAt: time.Now().Add(timeout).Format(time.RFC3339Nano),
			decision: make(chan HandshakeDecision, 1)}
		a.handshakes[h.ID] = h
		a.sysLog("info", "充电桩 %s（%s）请求连接，等待你在界面上决定", chargerID, remote)
		a.hub.broadcast(map[string]any{"t": "hs", "hs": h})
		a.mu.Unlock()
		select {
		case dec = <-h.decision:
		case <-time.After(timeout):
			dec = HandshakeDecision{Accept: false, Status: 503, Reason: T("等待手动确认超时")}
		case <-r.Context().Done():
			dec = HandshakeDecision{Accept: false, Status: 499, Reason: T("充电桩在等待期间放弃了连接")}
		}
		a.mu.Lock()
		delete(a.handshakes, h.ID)
		a.hub.broadcast(map[string]any{"t": "hsdone", "id": h.ID})
		a.mu.Unlock()
	default:
		if authOK {
			dec = HandshakeDecision{Accept: true}
		} else {
			dec = HandshakeDecision{Accept: false, Status: 401, Reason: "Basic Auth " + info.AuthResult}
		}
		a.mu.Unlock()
	}

	if !dec.Accept {
		if dec.Status == 0 {
			dec.Status = 401
		}
		a.mu.Lock()
		a.sysLog("warn", "拒绝了充电桩 %s（%s）的连接：HTTP %d %s", chargerID, remote, dec.Status, dec.Reason)
		a.mu.Unlock()
		if dec.Status == 499 {
			return
		}
		if dec.Status == 401 {
			w.Header().Set("WWW-Authenticate", `Basic realm="CSMS Workbench"`)
		}
		http.Error(w, http.StatusText(dec.Status), dec.Status)
		return
	}

	sub := dec.Subprotocol
	if sub == "" {
		sub = suggest
	}
	if sub == "__none__" {
		sub = ""
	}
	var hdr http.Header
	if sub != "" {
		hdr = http.Header{}
		hdr.Set("Sec-WebSocket-Protocol", sub)
	}
	ws, err := upgrader.Upgrade(w, r, hdr)
	if err != nil {
		a.mu.Lock()
		a.sysLog("error", "与 %s 的 WebSocket 升级失败：%v", chargerID, err)
		a.mu.Unlock()
		return
	}
	info.Subprotocol = sub

	a.mu.Lock()
	a.nextConn++
	c := &Conn{
		ID: fmt.Sprintf("c%d", a.nextConn), ChargerID: chargerID, Catalog: catalogFor(sub, info.Offered),
		State: "open", ConnectedAt: time.Now(), AutoPong: true, Policies: map[string]Policy{}, HS: info,
		Connectors: map[string]string{}, Txs: map[string]*TxInfo{}, pendingIn: map[string]*PendingIn{}, ws: ws,
		counts: map[string]int{},
	}
	// a 2.1 connection without its own defaults uses the 2.0.1 ones
	for _, cat := range catalogFamily(c.Catalog) {
		if d := a.cfg.DefaultPolicies[cat]; len(d) > 0 {
			c.Policies = clonePolicies(d)
			break
		}
	}
	_ = os.MkdirAll(filepath.Join(a.dataDir, "logs"), 0o755)
	fn := filepath.Join(a.dataDir, "logs", fmt.Sprintf("%s_%s_%s.jsonl", time.Now().Format("20060102_150405"), safeName(chargerID), c.ID))
	if f, err := os.Create(fn); err == nil {
		c.logFile = f
	}
	a.conns[c.ID] = c
	a.order = append(a.order, c.ID)
	subTxt := sub
	if subTxt == "" {
		subTxt = T("（未返回子协议）")
	}
	a.addLog(c, LogEntry{Dir: "sys", Kind: "open", Note: T("WebSocket 连接已建立。来源 %s，路径 %s，充电桩请求的子协议 %v，CSMS 返回 %s，认证：%s",
		remote, info.Path, info.Offered, subTxt, info.AuthResult)})
	a.sysLog("info", "充电桩 %s 已连接（%s，%s）", chargerID, remote, subTxt)
	a.pushConn(c)
	a.mu.Unlock()

	ws.SetPingHandler(func(data string) error {
		a.mu.Lock()
		a.addLog(c, LogEntry{Dir: "in", Kind: "ping", Raw: data})
		auto := c.AutoPong
		a.mu.Unlock()
		if auto {
			err := ws.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(5*time.Second))
			if err == nil {
				a.mu.Lock()
				a.addLog(c, LogEntry{Dir: "out", Kind: "pong", Raw: data, How: "auto"})
				a.mu.Unlock()
			}
		}
		return nil
	})
	ws.SetPongHandler(func(data string) error {
		a.mu.Lock()
		a.addLog(c, LogEntry{Dir: "in", Kind: "pong", Raw: data})
		a.mu.Unlock()
		return nil
	})
	go a.readLoop(c)
}

func (a *App) readLoop(c *Conn) {
	ws := c.ws
	ws.SetReadLimit(16 << 20)
	for {
		mt, data, err := ws.ReadMessage()
		if err != nil {
			a.onClosed(c, err)
			return
		}
		if mt == websocket.BinaryMessage {
			a.mu.Lock()
			a.addLog(c, LogEntry{Dir: "in", Kind: "bad", Raw: fmt.Sprintf("% x", data), Note: T("收到二进制帧（OCPP-J 只使用文本帧）")})
			a.mu.Unlock()
			continue
		}
		a.onText(c, data)
	}
}

func (a *App) onClosed(c *Conn, err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if c.closeTimer != nil {
		c.closeTimer.Stop()
	}
	info := T("连接已断开")
	var ce *websocket.CloseError
	if errors.As(err, &ce) {
		info = T("连接已关闭：code=%d reason=%q", ce.Code, ce.Text)
		if c.State == "closing" {
			info += T("（CSMS 主动关闭，充电桩已确认）")
		} else {
			info += T("（充电桩主动关闭）")
		}
	} else if c.abrupt {
		info = T("CSMS 直接断开了 TCP 连接（未发送 Close 帧）")
	} else if err != nil {
		info = T("连接中断（没有收到 Close 帧）：%v", err)
	}
	c.State = "closed"
	c.ClosedAt = time.Now()
	c.CloseInfo = info
	for id, p := range c.pendingIn {
		if p.timer != nil {
			p.timer.Stop()
		}
		delete(c.pendingIn, id)
	}
	a.addLog(c, LogEntry{Dir: "sys", Kind: "close", Note: info})
	a.sysLog("info", "充电桩 %s（%s）：%s", c.ChargerID, c.ID, info)
	_ = c.ws.NetConn().Close()
	if c.logFile != nil {
		_ = c.logFile.Close()
		c.logFile = nil
	}
	a.pushConn(c)
}

func (a *App) decideHandshake(id string, d HandshakeDecision) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	h := a.handshakes[id]
	if h == nil {
		return tErr("该连接请求已不存在（可能已超时）")
	}
	select {
	case h.decision <- d:
	default:
	}
	return nil
}
