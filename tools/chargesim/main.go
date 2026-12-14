// chargesim is a tiny OCPP charger simulator used to exercise CSMS Workbench.
// It connects, sends a scripted sequence and answers CSMS requests with "Accepted".
//
//	go run ./tools/chargesim -url ws://127.0.0.1:9000/ocpp/SIM001 -proto ocpp2.0.1
//	go run ./tools/chargesim -url ws://127.0.0.1:9000/ocpp/SIM21 -proto ocpp2.1   (also sends a 2.1 SEND frame)
package main

import (
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

var (
	ws      *websocket.Conn
	wmu     sync.Mutex
	pending = map[string]chan []json.RawMessage{}
	pmu     sync.Mutex
	seq     int
)

func now() string { return time.Now().UTC().Format("2006-01-02T15:04:05.000Z") }

func send(v any) {
	b, _ := json.Marshal(v)
	wmu.Lock()
	defer wmu.Unlock()
	log.Printf("→ %s", b)
	if err := ws.WriteMessage(websocket.TextMessage, b); err != nil {
		log.Printf("write: %v", err)
	}
}

// call sends a CALL and waits for the response (or timeout).
func call(action string, payload any, timeout time.Duration) []json.RawMessage {
	seq++
	id := fmt.Sprintf("sim-%d", seq)
	ch := make(chan []json.RawMessage, 1)
	pmu.Lock()
	pending[id] = ch
	pmu.Unlock()
	send([]any{2, id, action, payload})
	select {
	case r := <-ch:
		return r
	case <-time.After(timeout):
		log.Printf("   (no response to %s within %s)", action, timeout)
		return nil
	}
}

func main() {
	url := flag.String("url", "ws://127.0.0.1:9000/ocpp/SIM001", "CSMS URL including charger ID")
	proto := flag.String("proto", "ocpp2.0.1", "comma-separated subprotocols to offer")
	user := flag.String("user", "", "Basic Auth user (default: charger ID)")
	pass := flag.String("pass", "", "Basic Auth password (empty = no auth header)")
	script := flag.String("script", "basic", "basic | idle | pnc16 (OCPP 1.6 Plug & Charge over DataTransfer) | price16 (1.6 transaction for California pricing)")
	stay := flag.Duration("stay", 30*time.Second, "how long to stay connected after the script")
	insecure := flag.Bool("insecure", false, "skip TLS certificate verification (wss with self-signed cert)")
	flag.Parse()

	hdr := http.Header{}
	if *pass != "" {
		u := *user
		if u == "" {
			u = (*url)[strings.LastIndex(*url, "/")+1:]
		}
		hdr.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(u+":"+*pass)))
	}
	d := websocket.Dialer{Subprotocols: strings.Split(*proto, ","), HandshakeTimeout: 150 * time.Second}
	if *insecure {
		d.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	var resp *http.Response
	var err error
	ws, resp, err = d.Dial(*url, hdr)
	if err != nil {
		code := 0
		if resp != nil {
			code = resp.StatusCode
		}
		log.Fatalf("connect failed: %v (HTTP %d)", err, code)
	}
	log.Printf("connected, subprotocol=%q", ws.Subprotocol())

	go func() {
		for {
			_, b, err := ws.ReadMessage()
			if err != nil {
				log.Printf("read end: %v", err)
				return
			}
			log.Printf("← %s", b)
			var arr []json.RawMessage
			if json.Unmarshal(b, &arr) != nil || len(arr) < 3 {
				continue
			}
			var typ int
			var id string
			_ = json.Unmarshal(arr[0], &typ)
			_ = json.Unmarshal(arr[1], &id)
			switch typ {
			case 2:
				var action string
				_ = json.Unmarshal(arr[2], &action)
				switch action {
				case "GetVariables":
					send([]any{3, id, map[string]any{"getVariableResult": []any{map[string]any{"attributeStatus": "Accepted", "component": map[string]any{"name": "TxCtrlr"}, "variable": map[string]any{"name": "StopTxOnInvalidId"}, "attributeValue": "true"}}}})
				case "UnknownThing":
					send([]any{4, id, "NotImplemented", "", map[string]any{}})
				default:
					send([]any{3, id, map[string]any{"status": "Accepted"}})
				}
			case 3, 4, 5:
				pmu.Lock()
				ch := pending[id]
				delete(pending, id)
				pmu.Unlock()
				if ch != nil {
					ch <- arr
				}
			}
		}
	}()

	if *script == "basic" {
		if strings.HasPrefix(ws.Subprotocol(), "ocpp1.6") {
			call("BootNotification", map[string]any{"chargePointVendor": "Sim", "chargePointModel": "Sim-16"}, 40*time.Second)
			call("StatusNotification", map[string]any{"connectorId": 1, "errorCode": "NoError", "status": "Available"}, 40*time.Second)
			call("Authorize", map[string]any{"idTag": "CARD01"}, 40*time.Second)
			r := call("StartTransaction", map[string]any{"connectorId": 1, "idTag": "CARD01", "meterStart": 0, "timestamp": now()}, 60*time.Second)
			if r != nil {
				log.Printf("   StartTransaction result: %s", r[2])
			}
		} else {
			call("BootNotification", map[string]any{"reason": "PowerUp", "chargingStation": map[string]any{"model": "Sim-201", "vendorName": "Sim"}}, 40*time.Second)
			call("StatusNotification", map[string]any{"timestamp": now(), "connectorStatus": "Available", "evseId": 1, "connectorId": 1}, 40*time.Second)
			call("Heartbeat", map[string]any{}, 40*time.Second)
			call("Authorize", map[string]any{"idToken": map[string]any{"idToken": "CARD01", "type": "ISO14443"}}, 40*time.Second)
			r := call("TransactionEvent", map[string]any{"eventType": "Started", "timestamp": now(), "triggerReason": "Authorized", "seqNo": 0,
				"transactionInfo": map[string]any{"transactionId": "TX-SIM-1"}, "idToken": map[string]any{"idToken": "CARD01", "type": "ISO14443"}, "evse": map[string]any{"id": 1, "connectorId": 1}}, 90*time.Second)
			if r != nil {
				log.Printf("   TransactionEvent result: %s", r[len(r)-1])
			}
			call("DataTransfer", map[string]any{"vendorId": "sim"}, 40*time.Second)
			call("SomethingCustom", map[string]any{}, 40*time.Second)
			if strings.HasPrefix(ws.Subprotocol(), "ocpp2.1") {
				// OCPP 2.1 SEND frame: one-way, the CSMS must not answer
				send([]any{6, "sim-send-1", "NotifyPeriodicEventStream", map[string]any{"id": 1, "pending": 0, "basetime": now(),
					"data": []any{map[string]any{"t": 0, "v": "230.1"}}}})
			}
		}
	}
	if *script == "pnc16" || *script == "price16" {
		call("BootNotification", map[string]any{"chargePointVendor": "Sim", "chargePointModel": "Sim-16"}, 40*time.Second)
		call("StatusNotification", map[string]any{"connectorId": 1, "errorCode": "NoError", "status": "Available"}, 40*time.Second)
	}
	if *script == "pnc16" {
		// OCA application note "Using ISO 15118 Plug & Charge with OCPP 1.6": data is a JSON string
		pnc := func(mid string, data any) {
			b, _ := json.Marshal(data)
			call("DataTransfer", map[string]any{"vendorId": "org.openchargealliance.iso15118pnc", "messageId": mid, "data": string(b)}, 60*time.Second)
		}
		pnc("SignCertificate", map[string]any{"csr": "-----BEGIN CERTIFICATE REQUEST-----\nMIIB...\n-----END CERTIFICATE REQUEST-----"})
		pnc("Get15118EVCertificate", map[string]any{"iso15118SchemaVersion": "urn:iso:15118:2:2013:MsgDef", "action": "Install", "exiRequest": "AAECAw=="})
		ocspRequest := map[string]any{
			"hashAlgorithm":  "SHA256",
			"issuerNameHash": strings.Repeat("a", 64),
			"issuerKeyHash":  strings.Repeat("b", 64),
			"serialNumber":   "01",
			"responderURL":   "http://ocsp.example.com",
		}
		pnc("GetCertificateStatus", map[string]any{"ocspRequestData": ocspRequest})
		pnc("Authorize", map[string]any{
			"idToken":                     map[string]any{"idToken": "EMAID-SIM-0001"},
			"iso15118CertificateHashData": []any{ocspRequest},
		})
		r := call("StartTransaction", map[string]any{"connectorId": 1, "idTag": "EMAID-SIM-0001", "meterStart": 0, "timestamp": now()}, 60*time.Second)
		if r != nil {
			log.Printf("   StartTransaction result: %s", r[2])
		}
	}
	if *script == "price16" {
		call("Authorize", map[string]any{"idTag": "CARD01"}, 40*time.Second)
		r := call("StartTransaction", map[string]any{"connectorId": 1, "idTag": "CARD01", "meterStart": 0, "timestamp": now()}, 60*time.Second)
		var tx any = 1
		if r != nil {
			var res map[string]any
			_ = json.Unmarshal(r[2], &res)
			tx = res["transactionId"]
		}
		for i := 1; i <= 2; i++ {
			time.Sleep(2 * time.Second)
			call("MeterValues", map[string]any{"connectorId": 1, "transactionId": tx, "meterValue": []any{map[string]any{"timestamp": now(),
				"sampledValue": []any{map[string]any{"value": fmt.Sprint(i * 1000), "measurand": "Energy.Active.Import.Register", "unit": "Wh"}}}}}, 40*time.Second)
		}
		time.Sleep(2 * time.Second)
		call("StopTransaction", map[string]any{"transactionId": tx, "meterStop": 3000, "timestamp": now(), "reason": "Local"}, 60*time.Second)
	}
	time.Sleep(*stay)
	_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, "sim done"), time.Now().Add(time.Second))
	time.Sleep(300 * time.Millisecond)
}
