package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// needsText reports whether a source string is Chinese text that must be translated.
func needsText(s string) bool {
	for _, r := range s {
		if r >= 0x3000 {
			return true
		}
	}
	return false
}

var (
	reJSKey    = regexp.MustCompile(`\btn?\('((?:[^'\\]|\\.)*)'`)
	reGoKey    = regexp.MustCompile(`\b(?:T|tr|tErr)\(\s*("(?:[^"\\\n]|\\.)*")`)
	reGoLog    = regexp.MustCompile(`sysLog\("\w+",\s*("(?:[^"\\\n]|\\.)*")`)
	reHTMLText = regexp.MustCompile(`data-i18n[^>]*>(?:<[^>]+>)*([^<]*)`)
	reHTMLAttr = regexp.MustCompile(`\b(?:placeholder|title)="([^"]*)"`)
	rePlace    = regexp.MustCompile(`\{\{[^}]*\}\}|%[-+# 0-9.]*[sdvqxfT%]|\{[a-zA-Z_][a-zA-Z0-9_]*\}|</?(?:b|i|u|em|strong|code|pre|br|p|ul|ol|li|table|tr|td|th|h[1-6]|a|span|div|kbd|small)\b`)
	reTags     = regexp.MustCompile(`</?[a-zA-Z0-9]+`)
)

// sourceKeys collects every string the program translates, with where it comes from.
func sourceKeys(t *testing.T) map[string]string {
	t.Helper()
	keys := map[string]string{}
	add := func(s, from string) {
		if needsText(s) {
			if _, ok := keys[s]; !ok {
				keys[s] = from
			}
		}
	}
	js, err := os.ReadFile("web/app.js")
	if err != nil {
		t.Fatal(err)
	}
	unJS := strings.NewReplacer(`\'`, `'`, `\"`, `"`, `\n`, "\n", `\\`, `\`)
	for _, m := range reJSKey.FindAllStringSubmatch(string(js), -1) {
		add(unJS.Replace(m[1]), "web/app.js")
	}
	for _, s := range []string{"无效", "连接", "关闭", "说明"} { // KIND_LABEL, translated where used
		add(s, "web/app.js KIND_LABEL")
	}
	html, err := os.ReadFile("web/index.html")
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range reHTMLText.FindAllStringSubmatch(string(html), -1) {
		add(strings.TrimSpace(m[1]), "web/index.html")
	}
	for _, m := range reHTMLAttr.FindAllStringSubmatch(string(html), -1) {
		add(m[1], "web/index.html")
	}
	gos, _ := filepath.Glob("*.go")
	for _, f := range gos {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		b, _ := os.ReadFile(f)
		for _, re := range []*regexp.Regexp{reGoKey, reGoLog} {
			for _, m := range re.FindAllStringSubmatch(string(b), -1) {
				s, err := strconv.Unquote(m[1])
				if err != nil {
					t.Fatalf("%s: %s: %v", f, m[1], err)
				}
				add(s, f)
			}
		}
	}
	_, raw, _, err := loadCatalogs()
	if err != nil {
		t.Fatal(err)
	}
	for name, b := range raw {
		rewriteCatalogText(b, func(s string) string { add(s, "catalog "+name); return s })
	}
	sets, _, err := loadScenarios()
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range sets {
		add(s.Name, "scenarios.json")
		add(s.Desc, "scenarios.json")
	}
	if len(keys) < 1000 {
		t.Fatalf("only %d source strings found; the scan is broken", len(keys))
	}
	return keys
}

func TestTranslationsComplete(t *testing.T) {
	keys := sourceKeys(t)
	for _, lang := range []string{"en", "ja"} {
		var miss []string
		for k, from := range keys {
			if _, ok := dicts[lang][k]; !ok {
				miss = append(miss, from+": "+strconv.Quote(k))
			}
		}
		sort.Strings(miss)
		if len(miss) > 0 {
			if len(miss) > 30 {
				miss = append(miss[:30], "…")
			}
			t.Errorf("%s: %d strings without a translation:\n%s", lang, len(miss), strings.Join(miss, "\n"))
		}
	}
}

func TestTranslationsKeepPlaceholders(t *testing.T) {
	parts := func(s string) []string {
		var out []string
		for _, x := range rePlace.FindAllString(s, -1) {
			out = append(out, strings.TrimLeft(x, "</"))
		}
		return out
	}
	// samePlaceholders: every placeholder and tag of the source is kept. A {{…}} written in
	// Chinese (an example such as {{req.字段}}) may be translated, so the translation may
	// hold that many other {{…}} instead.
	samePlaceholders := func(k, v string) bool {
		rest := parts(v)
		loose := 0
		for _, x := range parts(k) {
			if strings.HasPrefix(x, "{{") && needsText(x) {
				loose++
				continue
			}
			i := -1
			for j, y := range rest {
				if y == x {
					i = j
					break
				}
			}
			if i < 0 {
				return false
			}
			rest = append(rest[:i], rest[i+1:]...)
		}
		for _, y := range rest {
			if !strings.HasPrefix(y, "{{") {
				return false
			}
		}
		return len(rest) == loose
	}
	for _, lang := range []string{"en", "ja"} {
		for k, v := range dicts[lang] {
			if !samePlaceholders(k, v) {
				t.Errorf("%s: placeholders or tags differ\n  %q\n  %q", lang, k, v)
			}
		}
	}
}

func TestGuideTranslations(t *testing.T) {
	type page struct{ ID, Title, HTML string }
	read := func(name string) []page {
		b, err := catalogFS.ReadFile("catalog/" + name)
		if err != nil {
			t.Fatal(err)
		}
		var p []page
		if err := json.Unmarshal(b, &p); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		return p
	}
	src := read("guide.json")
	for _, lang := range []string{"en", "ja"} {
		dst := read("guide." + lang + ".json")
		if len(dst) != len(src) {
			t.Fatalf("guide.%s.json has %d pages, guide.json %d", lang, len(dst), len(src))
		}
		for i := range src {
			if dst[i].ID != src[i].ID {
				t.Errorf("guide.%s.json page %d is %q, want %q", lang, i, dst[i].ID, src[i].ID)
			}
			a, b := reTags.FindAllString(src[i].HTML, -1), reTags.FindAllString(dst[i].HTML, -1)
			if strings.Join(a, "") != strings.Join(b, "") {
				t.Errorf("guide.%s.json %s: HTML tags differ from guide.json", lang, src[i].ID)
			}
		}
	}
}
