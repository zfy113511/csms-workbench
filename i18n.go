package main

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"path"
	"strings"
	"sync/atomic"
)

// The source language is Chinese: every user-visible string is written in Chinese and
// doubles as its own translation key. i18n/<lang>/*.json map those strings to English
// or Japanese; a string without a translation is shown in Chinese.

//go:embed i18n
var i18nFS embed.FS

var langs = []string{"zh", "en", "ja"}

var (
	dicts   = map[string]map[string]string{} // lang -> zh -> text (read-only after init)
	curLang atomic.Value                     // string
)

func init() {
	curLang.Store("zh")
	_ = fs.WalkDir(i18nFS, "i18n", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".json") {
			return nil
		}
		lang := path.Base(path.Dir(p))
		b, err := i18nFS.ReadFile(p)
		if err != nil {
			return nil
		}
		m := map[string]string{}
		if err := json.Unmarshal(b, &m); err != nil {
			panic(fmt.Sprintf("%s: %v", p, err))
		}
		if dicts[lang] == nil {
			dicts[lang] = map[string]string{}
		}
		for k, v := range m {
			if v != "" {
				dicts[lang][k] = v
			}
		}
		return nil
	})
}

func validLang(l string) bool {
	for _, x := range langs {
		if x == l {
			return true
		}
	}
	return false
}

func setLang(l string) {
	if !validLang(l) {
		l = "zh"
	}
	curLang.Store(l)
}

func getLang() string { return curLang.Load().(string) }

// trIn translates one source string into a language.
func trIn(lang, s string) string {
	if lang == "zh" || s == "" {
		return s
	}
	if v, ok := dicts[lang][s]; ok {
		return v
	}
	return s
}

func tr(s string) string { return trIn(getLang(), s) }

// T translates a format string into the current language and fills it in.
func T(format string, args ...any) string {
	f := tr(format)
	if len(args) == 0 {
		return f
	}
	return fmt.Sprintf(f, args...)
}

// translateCatalog returns a copy of a catalog's JSON with its descriptive text translated.
// Payloads and identifiers stay as they are; preset names get a "label".
func translateCatalog(raw []byte, lang string) []byte {
	if lang == "zh" {
		return raw
	}
	return rewriteCatalogText(raw, func(s string) string { return trIn(lang, s) })
}

// rewriteCatalogText passes every descriptive string of a catalog through f; preset
// names keep their value and get f(name) as "label".
func rewriteCatalogText(raw []byte, f func(string) string) []byte {
	var v map[string]any
	if json.Unmarshal(raw, &v) != nil {
		return raw
	}
	t := func(x any) any {
		if s, ok := x.(string); ok {
			return f(s)
		}
		return x
	}
	for _, k := range []string{"title", "note"} {
		if x, ok := v[k]; ok {
			v[k] = t(x)
		}
	}
	if cats, ok := v["categories"].([]any); ok {
		for i := range cats {
			cats[i] = t(cats[i])
		}
	}
	if en, ok := v["enums"].(map[string]any); ok {
		for _, e := range en {
			em, _ := e.(map[string]any)
			if em == nil {
				continue
			}
			em["desc"] = t(em["desc"])
			if vals, ok := em["values"].([]any); ok {
				for _, row := range vals {
					if r, ok := row.([]any); ok && len(r) > 1 {
						r[1] = t(r[1])
					}
				}
			}
		}
	}
	fieldRows := func(x any) {
		if rows, ok := x.([]any); ok {
			for _, row := range rows {
				if r, ok := row.([]any); ok && len(r) > 3 {
					r[3] = t(r[3])
				}
			}
		}
	}
	presets := func(x any) {
		if list, ok := x.([]any); ok {
			for _, p := range list {
				if pm, ok := p.(map[string]any); ok {
					if n, ok := pm["name"].(string); ok {
						pm["label"] = f(n)
					}
				}
			}
		}
	}
	if msgs, ok := v["messages"].([]any); ok {
		for _, m := range msgs {
			mm, _ := m.(map[string]any)
			if mm == nil {
				continue
			}
			for _, k := range []string{"cat", "summary", "desc"} {
				if x, ok := mm[k]; ok {
					mm[k] = t(x)
				}
			}
			if notes, ok := mm["notes"].([]any); ok {
				for i := range notes {
					notes[i] = t(notes[i])
				}
			}
			fieldRows(mm["req"])
			fieldRows(mm["res"])
			presets(mm["requestPresets"])
			presets(mm["responsePresets"])
		}
	}
	b, err := json.Marshal(v)
	if err != nil {
		return raw
	}
	return b
}

// translateSets adds translated "label" / "descLabel" fields to built-in policy sets.
func translateSets(raw []byte, lang string) []byte {
	var list []map[string]any
	if json.Unmarshal(raw, &list) != nil {
		return raw
	}
	for _, s := range list {
		if n, ok := s["name"].(string); ok {
			s["label"] = trIn(lang, n)
		}
		if d, ok := s["desc"].(string); ok {
			s["descLabel"] = trIn(lang, d)
		}
	}
	b, _ := json.Marshal(list)
	return b
}
