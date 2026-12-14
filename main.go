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
	uiAddr := flag.String("ui", "127.0.0.1:8180", "管理界面监听地址（默认只允许本机访问）")
	dataDir := flag.String("data", "", "数据目录（配置、日志、证书），默认为程序所在目录下的 csms-data")
	noBrowser := flag.Bool("no-browser", false, "启动时不自动打开浏览器")
	showVersion := flag.Bool("version", false, "显示版本")
	webDir := flag.String("webdir", "", "（开发用）从此目录读取界面文件，而不是使用内置文件")
	flag.Parse()
	if *showVersion {
		fmt.Println("CSMS Workbench", appVersion)
		return
	}
	if *dataDir == "" {
		*dataDir = defaultDataDir()
	}
	if err := os.MkdirAll(*dataDir, 0o755); err != nil {
		log.Fatalf("无法创建数据目录 %s：%v", *dataDir, err)
	}

	app, err := newApp(*dataDir)
	if err != nil {
		log.Fatalf("初始化失败：%v", err)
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
		log.Fatalf("无法启动管理界面：%v", err)
	}
	uiHost := host
	if uiHost == "0.0.0.0" || uiHost == "" {
		uiHost = "127.0.0.1"
	}
	url := fmt.Sprintf("http://%s:%d/", uiHost, ln.Addr().(*net.TCPAddr).Port)

	fmt.Println("==============================================")
	fmt.Println(" CSMS Workbench", appVersion, "— OCPP 测试用 CSMS")
	fmt.Println("==============================================")
	fmt.Println(" 管理界面：", url)
	fmt.Println(" 数据目录：", *dataDir)
	fmt.Println(" 关闭此窗口即退出程序。")
	fmt.Println()

	if app.cfg.AutoStart {
		if err := app.startListener(); err != nil {
			fmt.Println(" OCPP 服务未能启动：", err)
		} else {
			fmt.Printf(" OCPP 服务监听：%s:%d\n", app.cfg.ListenIP, app.cfg.Port)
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
