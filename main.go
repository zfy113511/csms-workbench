package main

import (
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

var appVersion = "dev"

func defaultDataDir() string {
	exe, err := os.Executable()
	if err == nil {
		dir := filepath.Dir(exe)
		tmp := os.TempDir()
		// `go run` builds into the temp dir; use the working directory then
		if !strings.HasPrefix(dir, tmp) && !strings.Contains(dir, "go-build") {
			return filepath.Join(dir, "csms-data")
		}
	}
	wd, _ := os.Getwd()
	return filepath.Join(wd, "csms-data")
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	case "darwin":
		cmd = exec.Command("open", url)
	default:
		cmd = exec.Command("xdg-open", url)
	}
	_ = cmd.Start()
}

func main() {
	uiAddr := flag.String("ui", "127.0.0.1:8180", "web UI address (default: this computer only) / 管理界面监听地址")
	dataDir := flag.String("data", "", "data folder for config, logs and certificates (default: csms-data next to the program) / 数据目录")
	noBrowser := flag.Bool("no-browser", false, "do not open the browser at start / 启动时不打开浏览器")
	showVersion := flag.Bool("version", false, "print the version / 显示版本")
	webDir := flag.String("webdir", "", "(development) serve the web UI from this folder instead of the built-in files")
	flag.Parse()
	if *showVersion {
		fmt.Println("CSMS Workbench", appVersion)
		return
	}
	if *dataDir == "" {
		*dataDir = defaultDataDir()
	}
	if err := os.MkdirAll(*dataDir, 0o755); err != nil {
		log.Fatalf("cannot create data folder %s: %v", *dataDir, err)
	}

	app, err := newApp(*dataDir)
	if err != nil {
		log.Fatalf("init failed: %v", err)
	}
	app.webDir = *webDir

	// UI listener: try the requested port, then the next few.
	var ln net.Listener
	host, port, _ := net.SplitHostPort(*uiAddr)
	var p int
	fmt.Sscan(port, &p)
	for i := 0; i < 20; i++ {
		ln, err = net.Listen("tcp", net.JoinHostPort(host, fmt.Sprint(p+i)))
		if err == nil {
			break
		}
	}
	if err != nil {
		log.Fatalf("cannot start the web UI: %v", err)
	}
	uiHost := host
	if uiHost == "0.0.0.0" || uiHost == "" {
		uiHost = "127.0.0.1"
	}
	url := fmt.Sprintf("http://%s:%d/", uiHost, ln.Addr().(*net.TCPAddr).Port)

	fmt.Println("==============================================")
	fmt.Println(" CSMS Workbench", appVersion, T("— OCPP 测试用 CSMS"))
	fmt.Println("==============================================")
	fmt.Println(T(" 管理界面："), url)
	fmt.Println(T(" 数据目录："), *dataDir)
	fmt.Println(T(" 关闭此窗口即退出程序。"))
	fmt.Println()

	if app.cfg.AutoStart {
		if err := app.startListener(); err != nil {
			fmt.Println(T(" OCPP 服务未能启动："), err)
		} else {
			fmt.Println(T(" OCPP 服务监听：%s:%d", app.cfg.ListenIP, app.cfg.Port))
		}
	}
	if !*noBrowser {
		go func() {
			time.Sleep(400 * time.Millisecond)
			openBrowser(url)
		}()
	}
	srv := &http.Server{Handler: app.routes(), ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(srv.Serve(ln))
}
