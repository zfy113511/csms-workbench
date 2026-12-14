package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Payload templates are JSON text that may contain {{placeholders}}.
//
//   "{{expr}}"  (a whole JSON string)  -> replaced by the typed JSON value (number stays a number)
//   {{expr}}    (anywhere else)        -> replaced by the value's text form
//
// Supported expressions: now, now+N, now-N (seconds), uuid, seq, rand,
// chargerId, lastTx, lastIdToken, msgId (ID of the request being answered),
// req.<path> (fields of the request being answered).

var (
	phQuoted = regexp.MustCompile(`"\{\{\s*([^{}"]+?)\s*\}\}"`)
	phBare   = regexp.MustCompile(`\{\{\s*([^{}]+?)\s*\}\}`)
)

type tmplCtx struct {
	ChargerID   string
	MsgID       string
	Req         any
	LastTx      any
	LastIdToken string
	Seq         func() int64
}

func isoTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func (c *tmplCtx) eval(expr string) (any, error) {
	switch {
	case expr == "now":
		return isoTime(time.Now()), nil
	case strings.HasPrefix(expr, "now+") || strings.HasPrefix(expr, "now-"):
		n, err := strconv.Atoi(strings.TrimSpace(expr[4:]))
		if err != nil {
			return nil, tErr("无法解析时间偏移 %q", expr)
		}
		if expr[3] == '-' {
			n = -n
		}
		return isoTime(time.Now().Add(time.Duration(n) * time.Second)), nil
	case expr == "uuid":
		return newUUID(), nil
	case expr == "seq":
		return c.Seq(), nil
	case expr == "rand":
		n, _ := rand.Int(rand.Reader, big.NewInt(900000))
		return n.Int64() + 100000, nil
	case expr == "chargerId":
		return c.ChargerID, nil
	case expr == "msgId":
		if c.MsgID == "" {
			return nil, tErr("{{msgId}}：这里没有正在回复的请求")
		}
		return c.MsgID, nil
	case expr == "lastTx":
		if c.LastTx == nil {
			return nil, tErr("{{lastTx}}：本连接还没有出现过交易 ID")
		}
		return c.LastTx, nil
	case expr == "lastIdToken":
		if c.LastIdToken == "" {
			return nil, tErr("{{lastIdToken}}：本连接还没有出现过 idToken/idTag")
		}
		return c.LastIdToken, nil
	case strings.HasPrefix(expr, "req."):
		if c.Req == nil {
			return nil, tErr("{{%s}}：没有可引用的请求消息", expr)
		}
		v, ok := walkPath(c.Req, strings.Split(expr[4:], "."))
		if !ok {
			return nil, tErr("{{%s}}：请求中没有这个字段", expr)
		}
		return v, nil
	}
	return nil, tErr("未知占位符 {{%s}}", expr)
}

func walkPath(v any, parts []string) (any, bool) {
	for _, p := range parts {
		switch t := v.(type) {
		case map[string]any:
			x, ok := t[p]
			if !ok {
				return nil, false
			}
			v = x
		case []any:
			i, err := strconv.Atoi(p)
			if err != nil || i < 0 || i >= len(t) {
				return nil, false
			}
			v = t[i]
		default:
			return nil, false
		}
	}
	return v, true
}

func renderTemplate(tpl string, ctx *tmplCtx) (string, error) {
	var firstErr error
	keep := func(err error) {
		if firstErr == nil {
			firstErr = err
		}
	}
	out := phQuoted.ReplaceAllStringFunc(tpl, func(m string) string {
		expr := strings.TrimSpace(phQuoted.FindStringSubmatch(m)[1])
		v, err := ctx.eval(expr)
		if err != nil {
			keep(err)
			return m
		}
		b, _ := json.Marshal(v)
		return string(b)
	})
	out = phBare.ReplaceAllStringFunc(out, func(m string) string {
		expr := strings.TrimSpace(phBare.FindStringSubmatch(m)[1])
		v, err := ctx.eval(expr)
		if err != nil {
			keep(err)
			return m
		}
		if s, ok := v.(string); ok {
			b, _ := json.Marshal(s)
			return string(b[1 : len(b)-1])
		}
		b, _ := json.Marshal(v)
		return string(b)
	})
	if firstErr != nil {
		return "", firstErr
	}
	return out, nil
}

// decodeAny decodes JSON keeping numbers exact.
func decodeAny(b []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(b))
	d.UseNumber()
	var v any
	if err := d.Decode(&v); err != nil {
		return nil, err
	}
	return v, nil
}

// compactJSON validates and compacts JSON text.
func compactJSON(s string) (json.RawMessage, error) {
	var buf bytes.Buffer
	if err := json.Compact(&buf, []byte(s)); err != nil {
		return nil, tErr("JSON 格式错误：%v", err)
	}
	return json.RawMessage(buf.Bytes()), nil
}
