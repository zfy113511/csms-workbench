# CSMS Workbench

[中文](README.md) | English | [日本語](README.ja.md)

A **test OCPP server (CSMS) with a graphical interface**. Connect a real charger to it, see every message the charger sends, and **decide yourself what the CSMS answers and sends**, to check how the charger behaves in each situation.

- **OCPP 1.6J** (with the security extensions), **OCPP 2.0.1** and **OCPP 2.1** (the new 2.1 messages plus SEND / CALLRESULTERROR frames), chosen from the WebSocket subprotocol
- Several chargers at once, each connection controlled on its own
- One file for Windows or Linux, nothing to install; the interface opens in the browser, in **Chinese / English / Japanese** (switch at the top right)
- Built-in OCPP manual: what each message is for, field tables, enum values, step-by-step test scenarios

## Download and run

Download the archive for your system from [Releases](../../releases):

| System | File |
|---|---|
| Windows 64-bit | `csms-workbench_windows_amd64.zip` |
| Linux x86_64 | `csms-workbench_linux_amd64.tar.gz` |
| Linux ARM64 | `csms-workbench_linux_arm64.tar.gz` |

**Windows**: unzip and double-click `csms-workbench.exe`. A console window opens (closing it quits the program) and the interface opens in the browser.

- On the first run Windows Firewall asks whether to allow network access. Tick **Private networks** (and **Public networks** if the current network is classed as public) and allow, or the charger cannot connect.
- The program is not code-signed, so SmartScreen may say "Windows protected your PC": click "More info → Run anyway".

**Linux**:

```bash
tar xzf csms-workbench_linux_amd64.tar.gz
./csms-workbench
```

Then open the address the program prints (default `http://127.0.0.1:8180/`).

## Connect a charger

1. By default the program listens on **port 9000** on all network interfaces. The top bar shows the addresses to use, for example `ws://192.168.1.20:9000/ocpp/<charger ID>`.
2. Enter that address as the charger's CSMS URL, with the charger's own ID at the end.
3. IP, port, TLS (wss), Basic Auth passwords and so on are under **Settings** at the top right.

The path of the address can be anything: the program takes its last segment as the charger ID.

## Features

| Feature | What it does |
|---|---|
| Message log | Every message sent and received, in time order; click a row for the full JSON; export as TXT / JSON; also saved to `csms-data/logs/` |
| Reply policy | For each message the charger sends: auto reply (with a preset) / manual reply / delayed reply / no reply / CallError / raw frame; `*` sets the reply for unknown actions |
| Rules | Choose a different reply by request content (e.g. `eventType = Started`, a given card ID, a vendorId) or by how many times it arrived (`$count`, or `$chargerCount` across reconnects) |
| Follow-up commands | After a message is handled, wait a set time and send a command (e.g. Blocked, then a remote start with the same card 10 s later); can use fields of the request |
| Policy sets | Switch a whole set of policies in one click: 34 built-in test setups, or save your own |
| Official 1.6 extensions | **Plug & Charge (ISO 15118)** and **California pricing** (SetUserPrice / RunningCost / FinalCost) over DataTransfer, as specified in the OCA application notes: presets, policy sets and manual pages |
| Pending | Messages set to manual wait here; pick a preset or edit the content, then send a CallResult or CallError |
| Send command | The CSMS sends any message (RequestStartTransaction, Reset, GetVariables…), with presets, optionally delayed |
| Handshake control | Accept automatically / confirm by hand (choose the subprotocol returned, or answer 401/403/404…) / reject all |
| Security | Basic Auth password check (security profiles 1/2), TLS with an auto-generated self-signed certificate, client certificates logged (profile 3) |
| Connection control | Send a Close frame (any code), drop TCP, send Ping, stop answering Pong, send any raw frame |
| Presets and templates | Over 600 built-in reply/request presets (all status values, plus malformed replies); save your own; placeholders such as `{{now}}`, `{{seq}}`, `{{lastTx}}`, `{{msgId}}`, `{{req.field}}` |
| Manual | Every message (1.6: 39, 2.0.1: 64, new in 2.1: 28) with purpose, fields, enum values and test notes; connection setup, security profiles, CallError, common configuration variables; rules, follow-ups and malformed-reply testing; test scenarios |

## Typical tests (steps in the interface under "Manual → Test scenarios")

- Reply `Blocked` to TransactionEvent `Started` and see whether the charger stops the transaction (depends on `TxCtrlr.StopTxOnInvalidId`)
- Send `RequestStartTransaction` from the CSMS and watch the charger's response and the messages that follow
- After a `Blocked`, does a remote start with the same idToken work (depends on `AuthorizeRemoteStart` and the authorization cache)
- Turn on the Basic Auth check and watch the charger's reconnects with a wrong password
- No reply / CallError / raw frames (wrong message ID, broken JSON) / dropped connections: how the charger retries and reconnects
- Replies that change with the count: BootNotification Pending a few times and then Accepted, first card presentation rejected and the second accepted

## Command line

```
csms-workbench [-ui 127.0.0.1:8180] [-data folder] [-no-browser] [-version]
```

- `-ui`: address of the interface. By default only this computer can open it; `0.0.0.0:8180` allows other computers (the interface has no password).
- `-data`: folder for configuration, logs and certificates; default `csms-data` next to the program.

## Charger simulator

The archive also contains `chargesim`, a simple charger simulator for trying the interface without a real charger:

```bash
chargesim -url ws://127.0.0.1:9000/ocpp/SIM001 -proto ocpp2.0.1
chargesim -url ws://127.0.0.1:9000/ocpp/SIM16 -proto ocpp1.6
chargesim -url ws://127.0.0.1:9000/ocpp/SIM21 -proto ocpp2.1
```

It sends BootNotification, StatusNotification, Authorize, TransactionEvent (or StartTransaction) and so on, and answers Accepted to commands from the CSMS.

For 1.6 you can add `-script pnc16` (Plug & Charge messages over DataTransfer) or `-script price16` (one complete transaction, for the California pricing policy set).

## Build from source

Needs Go 1.22 or later:

```bash
go build -o csms-workbench .
GOOS=windows GOARCH=amd64 go build -o csms-workbench.exe .
```

The interface (`web/`), the message catalogs (`catalog/`) and the translations (`i18n/`) are embedded in the program. Interface text uses the Chinese string as its key; English and Japanese are in `i18n/en` and `i18n/ja`, and `go test` fails if any text has no translation.

## Notes

- This is a test tool. It does not validate against the OCPP JSON schemas, so you can send non-compliant messages on purpose.
- The field descriptions in the manual are summaries written for testing. The OCPP specification published by the Open Charge Alliance is the authority. The new OCPP 2.1 messages have not yet been tried with a real 2.1 charger.
- The English and Japanese translations were made with AI and may contain mistakes.
