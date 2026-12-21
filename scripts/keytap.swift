import CoreGraphics
import Foundation

// 开发自检用：模拟按下 / 松开触发键（默认「右 Option」，第一个参数写 fn 则模拟 Fn 键）。
// 用法：keytap [fn] <按住毫秒> [<间隔毫秒> <按住毫秒> ...]

var args = Array(CommandLine.arguments.dropFirst())
var keyCode: Int64 = 61
var downFlags: UInt64 = CGEventFlags.maskAlternate.rawValue | 0x40
if args.first == "fn" {
    args.removeFirst()
    keyCode = 63
    downFlags = CGEventFlags.maskSecondaryFn.rawValue
} else if args.first == "rshift" {
    // 右 Shift：自检默认用它
    args.removeFirst()
    keyCode = 60
    downFlags = CGEventFlags.maskShift.rawValue | 0x04
} else if args.first == "rcmd" {
    // 右 Command
    args.removeFirst()
    keyCode = 54
    downFlags = CGEventFlags.maskCommand.rawValue | 0x10
}

func post(down: Bool) {
    let source = CGEventSource(stateID: .hidSystemState)
    guard let event = CGEvent(source: source) else { return }
    event.type = .flagsChanged
    event.setIntegerValueField(.keyboardEventKeycode, value: keyCode)
    event.flags = CGEventFlags(rawValue: down ? downFlags : 0)
    event.post(tap: .cghidEventTap)
}

let durations = args.compactMap { UInt32($0) }
var isHold = true
for ms in durations {
    if isHold {
        post(down: true)
        usleep(ms * 1000)
        post(down: false)
    } else {
        usleep(ms * 1000)
    }
    isHold.toggle()
}
