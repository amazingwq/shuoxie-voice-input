import AppKit
import ApplicationServices
import CoreAudio
import CoreGraphics
import Foundation

// 说写 · 原生小助手
// 作用：1) 全局监听触发键的按下 / 松开   2) 把文字粘贴到当前光标处
// 与主程序通过标准输入 / 输出通信，每行一条消息。
//
// 输出（JSON，每行一条）:
//   {"t":"ready"}                    事件监听已就绪
//   {"t":"untrusted"}                还没有「辅助功能」权限，正在等待
//   {"t":"down","app":"","bundle":""} 触发键按下（附带当前最前面的应用）
//   {"t":"up"}                       触发键松开
//   {"t":"hold"}                     触发键按下超过半秒还没松开（说明不是「点一下」）
//   {"t":"other"}                    按住触发键时又按了别的键（说明用户在用组合键）
//   {"t":"esc"}                      录音过程中按了 Esc
//   {"t":"pasted","ok":true}         粘贴完成
//
// 输入（纯文本，每行一条）:
//   key <名称>            设置触发键：rightOption / rightCommand / rightControl / fn
//   esc <0|1>             是否拦截 Esc（录音和处理期间为 1）
//   swallow <0|1>         是否独占触发键（为 1 时其他应用收不到这个键）
//   duck <0|1>            录音时让电脑暂时静音（1 静音，0 恢复）。音乐不会暂停，只是听不到
//   paste <0|1> <base64>  粘贴文字；第一个参数表示粘贴后是否恢复原剪贴板
//   axwatch <id> <base64> 粘贴之后观察用户有没有修改这段文字（用于自动学习词典）
//   axstop                停止观察
//
// 观察到修改时输出：
//   {"t":"axwatch","id":1,"ok":true,"role":"AXTextArea"}   开始观察（ok 为 false 表示这个应用读不到）
//   {"t":"axedit","id":1,"original":"…","edited":"…"}      用户把这段文字改成了什么

let kOwnEventTag: Int64 = 0x5358_5745

struct KeySpec {
    let keyCode: Int64
    let deviceMask: UInt64
    let genericMask: UInt64
}

let keySpecs: [String: KeySpec] = [
    "rightOption": KeySpec(keyCode: 61, deviceMask: 0x40, genericMask: CGEventFlags.maskAlternate.rawValue),
    "leftOption": KeySpec(keyCode: 58, deviceMask: 0x20, genericMask: CGEventFlags.maskAlternate.rawValue),
    "rightCommand": KeySpec(keyCode: 54, deviceMask: 0x10, genericMask: CGEventFlags.maskCommand.rawValue),
    "rightControl": KeySpec(keyCode: 62, deviceMask: 0x2000, genericMask: CGEventFlags.maskControl.rawValue),
    "rightShift": KeySpec(keyCode: 60, deviceMask: 0x04, genericMask: CGEventFlags.maskShift.rawValue),
    "fn": KeySpec(keyCode: 63, deviceMask: 0, genericMask: CGEventFlags.maskSecondaryFn.rawValue),
]

// 所有区分左右的修饰键标志位
let allDeviceBits: UInt64 = 0x20FF

var triggerName = "rightOption"
var triggerDown = false
var captureEsc = false
var escSwallowed = false
var swallowTrigger = false
// 排查问题用：打开后会报告看到的每一次修饰键变化（只有键的编号，没有输入内容）
var debugKeys = false
// 每按一次触发键加一，用来判断「半秒后还按着的是不是同一次按下」
var pressSerial = 0
let holdThreshold = 0.5
var eventTap: CFMachPort?
var retryTimer: Timer?

let emitLock = NSLock()

func emit(_ obj: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: obj, options: []) else { return }
    data.append(0x0A)
    emitLock.lock()
    FileHandle.standardOutput.write(data)
    emitLock.unlock()
}

func frontApp() -> (String, String) {
    let app = NSWorkspace.shared.frontmostApplication
    return (app?.localizedName ?? "", app?.bundleIdentifier ?? "")
}

// MARK: - 键盘事件监听

func tapCallback(
    proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, refcon: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    let pass = Unmanaged.passUnretained(event)

    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let tap = eventTap { CGEvent.tapEnable(tap: tap, enable: true) }
        return pass
    }
    // 自己发出的粘贴按键不处理
    if event.getIntegerValueField(.eventSourceUserData) == kOwnEventTag { return pass }
    guard let spec = keySpecs[triggerName] else { return pass }

    let code = event.getIntegerValueField(.keyboardEventKeycode)

    switch type {
    case .flagsChanged:
        if debugKeys { emit(["t": "flags", "code": Int(code), "raw": String(event.flags.rawValue, radix: 16)]) }
        if code == spec.keyCode {
            let raw = event.flags.rawValue
            let down: Bool
            if spec.deviceMask != 0 && ((raw & allDeviceBits) != 0 || (raw & spec.genericMask) == 0) {
                down = (raw & spec.deviceMask) != 0
            } else {
                down = (raw & spec.genericMask) != 0
            }
            if down != triggerDown {
                triggerDown = down
                let now = Int(ProcessInfo.processInfo.systemUptime * 1000)
                if down {
                    let (name, bundle) = frontApp()
                    pressSerial += 1
                    let serial = pressSerial
                    emit(["t": "down", "app": name, "bundle": bundle, "ts": now])
                    // 「是点了一下还是按住不放」由这里来判断并通知主程序。
                    // 不能让主程序自己计时：它忙的时候，松开的消息和它的计时器会抢先后，点按会被误判成按住。
                    DispatchQueue.main.asyncAfter(deadline: .now() + holdThreshold) {
                        if triggerDown && pressSerial == serial { emit(["t": "hold"]) }
                    }
                } else {
                    emit(["t": "up", "ts": now])
                }
            }
            // 独占触发键：不再把这次按下 / 松开传给其他应用
            if swallowTrigger { return nil }
        } else if triggerDown {
            emit(["t": "other"])
        }
    case .keyDown:
        if code == 53 && captureEsc {
            if event.getIntegerValueField(.keyboardEventAutorepeat) == 0 { emit(["t": "esc"]) }
            escSwallowed = true
            return nil
        }
        if triggerDown { emit(["t": "other"]) }
    case .keyUp:
        if code == 53 && escSwallowed {
            escSwallowed = false
            return nil
        }
    default:
        break
    }
    return pass
}

func installTap() -> Bool {
    let mask: CGEventMask =
        (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue)
        | (1 << CGEventType.flagsChanged.rawValue)
    guard
        let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
            callback: tapCallback,
            userInfo: nil)
    else { return false }
    eventTap = tap
    let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    return true
}

func startTap() {
    if installTap() {
        emit(["t": "ready"])
        return
    }
    emit(["t": "untrusted"])
    retryTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { timer in
        if installTap() {
            timer.invalidate()
            retryTimer = nil
            emit(["t": "ready"])
        }
    }
}

// MARK: - 粘贴

// 粘贴（要读写剪贴板）和静音（要和系统的声音服务通信）都可能被别的程序拖慢：
// 比如剪贴板里是某个应用「用到时才生成」的大块内容，读取时就得等它。
// 这些活统一放在这条单独的线上做，绝不占用监听键盘的主线程，否则一卡，全系统的按键都会跟着卡。
let workQueue = DispatchQueue(label: "shuoxie.work")

typealias PasteboardSnapshot = [[(String, Data)]]

var pendingSnapshot: PasteboardSnapshot?
var pendingRestore: DispatchWorkItem?

func snapshotPasteboard() -> PasteboardSnapshot {
    let pb = NSPasteboard.general
    var result: PasteboardSnapshot = []
    for item in pb.pasteboardItems ?? [] {
        var entries: [(String, Data)] = []
        for type in item.types {
            if let data = item.data(forType: type) { entries.append((type.rawValue, data)) }
        }
        if !entries.isEmpty { result.append(entries) }
    }
    return result
}

func restorePasteboard(_ snapshot: PasteboardSnapshot) {
    let pb = NSPasteboard.general
    pb.clearContents()
    if snapshot.isEmpty { return }
    let items: [NSPasteboardItem] = snapshot.map { entries in
        let item = NSPasteboardItem()
        for (type, data) in entries {
            item.setData(data, forType: NSPasteboard.PasteboardType(type))
        }
        return item
    }
    pb.writeObjects(items)
}

func postCommandV() {
    let source = CGEventSource(stateID: .combinedSessionState)
    let keyV: CGKeyCode = 9
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyV, keyDown: true),
        let up = CGEvent(keyboardEventSource: source, virtualKey: keyV, keyDown: false)
    else { return }
    down.flags = .maskCommand
    up.flags = .maskCommand
    down.setIntegerValueField(.eventSourceUserData, value: kOwnEventTag)
    up.setIntegerValueField(.eventSourceUserData, value: kOwnEventTag)
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
}

func paste(text: String, restore: Bool, attempt: Int = 0) {
    // 触发键还按着的话稍等一下，避免变成「Option + Cmd + V」之类的组合键
    if triggerDown && attempt < 30 {
        workQueue.asyncAfter(deadline: .now() + 0.05) {
            paste(text: text, restore: restore, attempt: attempt + 1)
        }
        return
    }

    let trusted = AXIsProcessTrusted()
    let pb = NSPasteboard.general

    // 如果上一次的恢复还没执行，沿用最初保存的内容，不要把我们自己写入的文字当成「原内容」
    pendingRestore?.cancel()
    pendingRestore = nil
    let snapshot: PasteboardSnapshot? = (restore && trusted) ? (pendingSnapshot ?? snapshotPasteboard()) : nil
    pendingSnapshot = snapshot

    pb.clearContents()
    if snapshot != nil {
        // 告诉剪贴板管理工具：这是临时内容，不必记录
        let transient = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
        pb.declareTypes([.string, transient], owner: nil)
        pb.setString(text, forType: .string)
        pb.setData(Data(), forType: transient)
    } else {
        pb.setString(text, forType: .string)
    }

    guard trusted else {
        // 没有权限模拟按键：文字留在剪贴板里，由用户手动粘贴
        emit(["t": "pasted", "ok": false])
        return
    }

    let changeCount = pb.changeCount
    workQueue.asyncAfter(deadline: .now() + 0.06) {
        postCommandV()
        emit(["t": "pasted", "ok": true])
        guard let snap = snapshot else { return }
        let work = DispatchWorkItem {
            // 这期间用户自己复制了别的东西，就不要覆盖
            if NSPasteboard.general.changeCount == changeCount { restorePasteboard(snap) }
            pendingSnapshot = nil
            pendingRestore = nil
        }
        pendingRestore = work
        workQueue.asyncAfter(deadline: .now() + 0.8, execute: work)
    }
}

// MARK: - 录音时让电脑静音

// 记住我们动过什么，结束时原样恢复。kind: "mute" 用的是静音开关；"volume" 是把音量调到 0（设备没有静音开关时）
var duckState: (device: AudioDeviceID, kind: String, previousVolume: Float32)?

func outputAddress(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
    return AudioObjectPropertyAddress(
        mSelector: selector, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
}

func defaultOutputDevice() -> AudioDeviceID? {
    var device = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain)
    let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device)
    return status == noErr && device != kAudioObjectUnknown ? device : nil
}

func isSettable(_ device: AudioDeviceID, _ address: inout AudioObjectPropertyAddress) -> Bool {
    guard AudioObjectHasProperty(device, &address) else { return false }
    var settable: DarwinBoolean = false
    return AudioObjectIsPropertySettable(device, &address, &settable) == noErr && settable.boolValue
}

func getMuted(_ device: AudioDeviceID) -> Bool? {
    var address = outputAddress(kAudioDevicePropertyMute)
    guard AudioObjectHasProperty(device, &address) else { return nil }
    var value: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr else { return nil }
    return value != 0
}

func setMuted(_ device: AudioDeviceID, _ muted: Bool) -> Bool {
    var address = outputAddress(kAudioDevicePropertyMute)
    guard isSettable(device, &address) else { return false }
    var value: UInt32 = muted ? 1 : 0
    return AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout<UInt32>.size), &value) == noErr
}

// 总音量（0–1）。'vmvc' 是系统「虚拟主音量」属性的编号
let kVirtualMainVolume: AudioObjectPropertySelector = 0x766D_7663

func getVolume(_ device: AudioDeviceID) -> Float32? {
    var address = outputAddress(kVirtualMainVolume)
    guard AudioObjectHasProperty(device, &address) else { return nil }
    var value: Float32 = 0
    var size = UInt32(MemoryLayout<Float32>.size)
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr else { return nil }
    return value
}

func setVolume(_ device: AudioDeviceID, _ volume: Float32) -> Bool {
    var address = outputAddress(kVirtualMainVolume)
    guard isSettable(device, &address) else { return false }
    var value = volume
    return AudioObjectSetPropertyData(device, &address, 0, nil, UInt32(MemoryLayout<Float32>.size), &value) == noErr
}

func duckOn() {
    if duckState != nil {
        emit(["t": "duck", "on": true, "changed": false])
        return
    }
    guard let device = defaultOutputDevice() else {
        emit(["t": "duck", "on": true, "changed": false, "note": "no-output-device"])
        return
    }
    if let muted = getMuted(device) {
        if muted {
            // 用户本来就静音了：什么都不动，结束时也不要替他取消静音
            emit(["t": "duck", "on": true, "changed": false, "note": "already-muted"])
            return
        }
        if setMuted(device, true) {
            duckState = (device, "mute", 0)
            emit(["t": "duck", "on": true, "changed": true, "kind": "mute"])
            return
        }
    }
    if let volume = getVolume(device), volume > 0, setVolume(device, 0) {
        duckState = (device, "volume", volume)
        emit(["t": "duck", "on": true, "changed": true, "kind": "volume"])
        return
    }
    emit(["t": "duck", "on": true, "changed": false, "note": "unsupported"])
}

func duckOff() {
    guard let state = duckState else {
        emit(["t": "duck", "on": false, "changed": false])
        return
    }
    duckState = nil
    let ok = state.kind == "mute" ? setMuted(state.device, false) : setVolume(state.device, state.previousVolume)
    emit(["t": "duck", "on": false, "changed": ok, "kind": state.kind])
}

// 小助手不管因为什么退出，都先把声音恢复，避免电脑一直处于静音。最多等 1 秒，不让退出被卡住
func restoreAudioBeforeExit() {
    let group = DispatchGroup()
    workQueue.async(group: group) {
        guard let state = duckState else { return }
        duckState = nil
        if state.kind == "mute" { _ = setMuted(state.device, false) } else { _ = setVolume(state.device, state.previousVolume) }
    }
    _ = group.wait(timeout: .now() + 1.0)
}

// MARK: - 观察用户粘贴后的修改（用于自动学习词典）
//
// 文字粘贴出去之后，继续读取那个输入框一小段时间。如果用户改动了刚粘贴的那段文字，
// 就把「原来的」和「改成的」报告给主程序，由主程序判断是不是语音识别听错了。
//
// 读取其他应用的界面内容要和那个应用通信，对方卡住时这里也会被拖住。
// 所以这部分全部放在单独的线程上做，绝不能占用监听键盘的主线程。

let axQueue = DispatchQueue(label: "shuoxie.ax")

func axAttr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func axString(_ element: AXUIElement, _ name: String) -> String? {
    return axAttr(element, name) as? String
}

// 光标位置（按 UTF-16 计）
func axSelectedRange(_ element: AXUIElement) -> CFRange? {
    guard let value = axAttr(element, kAXSelectedTextRangeAttribute as String),
        CFGetTypeID(value) == AXValueGetTypeID()
    else { return nil }
    var range = CFRange()
    return AXValueGetValue(value as! AXValue, .cfRange, &range) ? range : nil
}

// 找到某个应用里当前正在输入的那个文本框。返回（文本框，是否额外打开了对方的辅助功能支持）
func focusedTextElement(pid: pid_t) -> (AXUIElement?, Bool) {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    func lookup() -> AXUIElement? {
        guard let value = axAttr(app, kAXFocusedUIElementAttribute as String),
            CFGetTypeID(value) == AXUIElementGetTypeID()
        else { return nil }
        let element = value as! AXUIElement
        AXUIElementSetMessagingTimeout(element, 0.5)
        return element
    }
    if let element = lookup(), axString(element, kAXValueAttribute as String) != nil { return (element, false) }
    // 用 Electron 做的应用（Claude、Slack 等）默认不公开界面内容，要先请它打开。
    // 只对确实是 Electron 的应用这么做，不去打扰别的应用。
    guard let bundle = NSRunningApplication(processIdentifier: pid)?.bundleURL,
        FileManager.default.fileExists(
            atPath: bundle.appendingPathComponent("Contents/Frameworks/Electron Framework.framework").path)
    else { return (lookup(), false) }
    AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    for _ in 0..<5 {
        usleep(150_000)
        if let element = lookup(), axString(element, kAXValueAttribute as String) != nil { return (element, true) }
    }
    return (lookup(), true)
}

final class EditWatch {
    let id: Int
    let element: AXUIElement
    let pasted: String
    var before: NSString  // 上一次读到的整个文本框内容
    var start: Int  // 我们那段文字的起点
    var length: Int  // 我们那段文字现在的长度
    var segment: String  // 我们那段文字现在的样子
    var reported: String  // 已经报告过的样子
    var lastChange = Date()
    let startedAt = Date()
    var misses = 0

    init(id: Int, element: AXUIElement, pasted: String, before: NSString, start: Int) {
        self.id = id
        self.element = element
        self.pasted = pasted
        self.before = before
        self.start = start
        self.length = (pasted as NSString).length
        self.segment = pasted
        self.reported = pasted
    }
}

// 以下变量只在 axQueue 上读写
var currentWatch: EditWatch?
var watchTimer: DispatchSourceTimer?

func stopWatch(finalize: Bool) {
    watchTimer?.cancel()
    watchTimer = nil
    guard let watch = currentWatch else { return }
    currentWatch = nil
    if finalize && watch.segment != watch.reported {
        emit(["t": "axedit", "id": watch.id, "original": watch.pasted, "edited": watch.segment, "final": true])
    }
}

func reportIfStable(_ watch: EditWatch) {
    // 停手 3 秒以上才算改完，避免改到一半就拿去判断
    if watch.segment != watch.reported && Date().timeIntervalSince(watch.lastChange) >= 3.0 {
        watch.reported = watch.segment
        emit(["t": "axedit", "id": watch.id, "original": watch.pasted, "edited": watch.segment, "final": false])
    }
}

func pollWatch() {
    guard let watch = currentWatch else { return }
    if Date().timeIntervalSince(watch.startedAt) > 120 {
        stopWatch(finalize: true)
        return
    }
    guard let value = axString(watch.element, kAXValueAttribute as String) else {
        watch.misses += 1
        if watch.misses >= 3 { stopWatch(finalize: true) }
        return
    }
    watch.misses = 0
    let after = value as NSString
    if after.isEqual(to: watch.before as String) {
        reportIfStable(watch)
        return
    }

    let prefixLength = watch.start
    let suffixLength = watch.before.length - (watch.start + watch.length)
    let prefix = watch.before.substring(to: prefixLength)
    let prefixIntact = after.length >= prefixLength && after.substring(to: prefixLength) == prefix

    if prefixIntact {
        // 情况一：我们那段文字原封不动还在原位，变化发生在它后面（用户接着往下打字）→ 不算修改
        if after.length >= prefixLength + watch.length
            && after.substring(with: NSRange(location: prefixLength, length: watch.length)) == watch.segment
        {
            watch.before = after
            reportIfStable(watch)
            return
        }
        // 情况二：前面没变，我们那段文字变了 → 用户在改它。用「后面没变的部分」来确定它现在到哪里结束
        var common = 0
        let maxCommon = min(suffixLength, after.length - prefixLength)
        while common < maxCommon
            && watch.before.character(at: watch.before.length - 1 - common) == after.character(at: after.length - 1 - common)
        {
            common += 1
        }
        let newLength = after.length - prefixLength - common
        let newSegment = after.substring(with: NSRange(location: prefixLength, length: newLength))
        // 比原来长出太多，说明用户是在大段续写，不是在改错
        if newLength > (watch.pasted as NSString).length * 2 + 60 {
            stopWatch(finalize: false)
            return
        }
        watch.before = after
        watch.length = newLength
        if newSegment != watch.segment {
            watch.segment = newSegment
            watch.lastChange = Date()
        }
        reportIfStable(watch)
        return
    }

    // 情况三：前面的内容也变了。可能是用户在前面加了字 → 重新找到我们那段文字的位置
    let found = after.range(of: watch.segment, options: .backwards)
    if found.location != NSNotFound && !watch.segment.isEmpty {
        watch.before = after
        watch.start = found.location
        reportIfStable(watch)
        return
    }
    // 情况四：找不到了，多半是消息已经发出去、输入框被清空 → 以最后看到的样子为准，结束观察
    stopWatch(finalize: true)
}

func startWatch(id: Int, text: String, pid: pid_t, appName: String) {
    axQueue.async {
        stopWatch(finalize: true)
        guard AXIsProcessTrusted() else {
            emit(["t": "axwatch", "id": id, "ok": false, "reason": "untrusted"])
            return
        }
        let pasted = text as NSString
        var role = ""
        var reason = "no-text-field"
        var found: (AXUIElement, NSString, Int)?
        // 粘贴是异步生效的，等内容真正出现在文本框里
        for delay in [250_000, 400_000, 700_000] as [useconds_t] {
            usleep(delay)
            let (candidate, _) = focusedTextElement(pid: pid)
            guard let element = candidate else { continue }
            role = axString(element, kAXRoleAttribute as String) ?? ""
            if (axString(element, kAXSubroleAttribute as String) ?? "") == "AXSecureTextField" {
                reason = "secure-field"
                break
            }
            guard let value = axString(element, kAXValueAttribute as String) else { continue }
            let content = value as NSString
            if content.length > 60000 {
                reason = "too-long"
                break
            }
            var location = NSNotFound
            if let selection = axSelectedRange(element), selection.location >= pasted.length,
                selection.location <= content.length
            {
                let candidateRange = NSRange(location: selection.location - pasted.length, length: pasted.length)
                if content.substring(with: candidateRange) == text { location = candidateRange.location }
            }
            if location == NSNotFound { location = content.range(of: text, options: .backwards).location }
            if location != NSNotFound {
                found = (element, content, location)
                break
            }
            reason = "pasted-text-not-found"
        }
        guard let (element, content, location) = found else {
            emit(["t": "axwatch", "id": id, "ok": false, "role": role, "reason": reason, "app": appName])
            return
        }
        currentWatch = EditWatch(id: id, element: element, pasted: text, before: content, start: location)
        emit(["t": "axwatch", "id": id, "ok": true, "role": role, "app": appName])
        let timer = DispatchSource.makeTimerSource(queue: axQueue)
        timer.schedule(deadline: .now() + 0.8, repeating: 0.8)
        timer.setEventHandler { pollWatch() }
        watchTimer = timer
        timer.resume()
    }
}

// MARK: - 接收主程序的指令

func handle(line: String) {
    let parts = line.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true).map(String.init)
    guard let command = parts.first else { return }
    switch command {
    case "key":
        if parts.count >= 2, keySpecs[parts[1]] != nil {
            triggerName = parts[1]
            triggerDown = false
        }
    case "axwatch":
        guard parts.count >= 3, let id = Int(parts[1]), let data = Data(base64Encoded: parts[2]),
            let text = String(data: data, encoding: .utf8), !text.isEmpty,
            let front = NSWorkspace.shared.frontmostApplication
        else {
            emit(["t": "axwatch", "id": Int(parts.count >= 2 ? parts[1] : "") ?? 0, "ok": false, "reason": "bad-request"])
            return
        }
        startWatch(id: id, text: text, pid: front.processIdentifier, appName: front.localizedName ?? "")
    case "axstop":
        axQueue.async { stopWatch(finalize: true) }
    case "duck":
        let on = parts.count >= 2 && parts[1] == "1"
        workQueue.async { if on { duckOn() } else { duckOff() } }
    case "debug":
        debugKeys = parts.count >= 2 && parts[1] == "1"
    case "swallow":
        swallowTrigger = parts.count >= 2 && parts[1] == "1"
    case "esc":
        captureEsc = parts.count >= 2 && parts[1] == "1"
    case "paste":
        guard parts.count >= 3, let data = Data(base64Encoded: parts[2]),
            let text = String(data: data, encoding: .utf8)
        else {
            emit(["t": "pasted", "ok": false])
            return
        }
        let restore = parts[1] == "1"
        workQueue.async { paste(text: text, restore: restore) }
    case "ping":
        emit(["t": "pong", "trusted": AXIsProcessTrusted(), "tap": eventTap != nil])
    default:
        break
    }
}

// 探测模式：`shuoxie-helper --axprobe [秒数]` 等几秒后，报告最前面的应用能不能读到正在输入的文本框。
// 只输出文本框的类型和内容长度，不输出内容本身。
if let index = CommandLine.arguments.firstIndex(of: "--axprobe") {
    let wait = CommandLine.arguments.count > index + 1 ? (Double(CommandLine.arguments[index + 1]) ?? 0) : 0
    if wait > 0 { Thread.sleep(forTimeInterval: wait) }
    var result: [String: Any] = ["t": "axprobe", "trusted": AXIsProcessTrusted()]
    if let app = NSWorkspace.shared.frontmostApplication {
        result["app"] = app.localizedName ?? ""
        result["bundle"] = app.bundleIdentifier ?? ""
        let (candidate, enabledManually) = focusedTextElement(pid: app.processIdentifier)
        result["neededManualAccessibility"] = enabledManually
        if let element = candidate {
            result["role"] = axString(element, kAXRoleAttribute as String) ?? ""
            result["subrole"] = axString(element, kAXSubroleAttribute as String) ?? ""
            if let value = axString(element, kAXValueAttribute as String) {
                result["readable"] = true
                result["valueLength"] = (value as NSString).length
            } else {
                result["readable"] = false
            }
            if let range = axSelectedRange(element) { result["cursor"] = range.location }
        } else {
            result["readable"] = false
            result["role"] = "(no focused element)"
        }
    }
    emit(result)
    exit(0)
}

// 探测模式：`shuoxie-helper --axprobe-all` 逐个检查正在运行的应用，看它当前的输入焦点能不能读到。
// 分三步试：直接读 → 请它打开辅助功能支持（Electron 应用）→ 告诉它有读屏软件在用（Chrome 内核的应用）。
// 只输出类型和内容长度，不输出内容本身。
if CommandLine.arguments.contains("--axprobe-all") {
    func describe(_ app: AXUIElement) -> [String: Any]? {
        guard let value = axAttr(app, kAXFocusedUIElementAttribute as String),
            CFGetTypeID(value) == AXUIElementGetTypeID()
        else { return nil }
        let element = value as! AXUIElement
        AXUIElementSetMessagingTimeout(element, 0.5)
        var info: [String: Any] = ["role": axString(element, kAXRoleAttribute as String) ?? ""]
        if let text = axString(element, kAXValueAttribute as String) {
            info["readable"] = true
            info["length"] = (text as NSString).length
        } else {
            info["readable"] = false
        }
        info["hasCursor"] = axSelectedRange(element) != nil
        return info
    }
    for running in NSWorkspace.shared.runningApplications where running.activationPolicy == .regular {
        let app = AXUIElementCreateApplication(running.processIdentifier)
        AXUIElementSetMessagingTimeout(app, 0.5)
        var result: [String: Any] = ["app": running.localizedName ?? "", "bundle": running.bundleIdentifier ?? ""]
        var stage = "direct"
        var info = describe(app)
        if info == nil || info?["readable"] as? Bool != true {
            AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
            usleep(500_000)
            if let retry = describe(app), retry["readable"] as? Bool == true || info == nil {
                info = retry
                stage = "manual"
            }
        }
        if info == nil || info?["readable"] as? Bool != true {
            AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
            usleep(700_000)
            if let retry = describe(app), retry["readable"] as? Bool == true || info == nil {
                info = retry
                stage = "enhanced"
            }
            // 只是探测，用完就关掉，避免影响那个应用
            AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanFalse)
        }
        result["stage"] = stage
        result["focus"] = info ?? ["role": "(none)", "readable": false]
        emit(result)
    }
    exit(0)
}

// 命令行自检：`shuoxie-helper --selftest` 只检查能否启动，不监听键盘
if CommandLine.arguments.contains("--selftest") {
    var audio: [String: Any] = ["hasOutput": false]
    if let device = defaultOutputDevice() {
        var muteAddress = outputAddress(kAudioDevicePropertyMute)
        var volumeAddress = outputAddress(kVirtualMainVolume)
        audio = [
            "hasOutput": true,
            "muted": getMuted(device).map { $0 as Any } ?? "n/a",
            "muteSettable": isSettable(device, &muteAddress),
            "volume": getVolume(device).map { Double($0) as Any } ?? "n/a",
            "volumeSettable": isSettable(device, &volumeAddress),
        ]
    }
    emit(["t": "selftest", "trusted": AXIsProcessTrusted(), "keys": Array(keySpecs.keys).sorted(), "audio": audio])
    exit(0)
}

DispatchQueue.global(qos: .userInitiated).async {
    while let line = readLine(strippingNewline: true) {
        DispatchQueue.main.async { handle(line: line) }
    }
    // 主程序退出（输入通道关闭）时一起退出；退出前先恢复声音
    restoreAudioBeforeExit()
    exit(0)
}

// 被要求结束（主程序正常关闭小助手）时，同样先恢复声音
signal(SIGTERM, SIG_IGN)
let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
termSource.setEventHandler {
    restoreAudioBeforeExit()
    exit(0)
}
termSource.resume()

startTap()
RunLoop.main.run()
