import AppKit
import Foundation

// 生成应用图标和菜单栏图标（五根「声波」竖条）。
// 用法：make-icons <输出目录>

func renderPNG(size: Int, draw: (CGContext, CGFloat) -> Void) -> Data {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    rep.size = NSSize(width: size, height: size)
    let context = NSGraphicsContext(bitmapImageRep: rep)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    draw(context.cgContext, CGFloat(size))
    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

// 在 rect 中间画五根圆角竖条
func drawBars(_ c: CGContext, in rect: CGRect, color: CGColor, barWidth: CGFloat, gap: CGFloat, maxHeight: CGFloat) {
    let heights: [CGFloat] = [0.34, 0.66, 1.0, 0.66, 0.34]
    let total = CGFloat(heights.count) * barWidth + CGFloat(heights.count - 1) * gap
    var x = rect.midX - total / 2
    c.setFillColor(color)
    for h in heights {
        let height = max(barWidth, maxHeight * h)
        let bar = CGRect(x: x, y: rect.midY - height / 2, width: barWidth, height: height)
        c.addPath(CGPath(roundedRect: bar, cornerWidth: barWidth / 2, cornerHeight: barWidth / 2, transform: nil))
        c.fillPath()
        x += barWidth + gap
    }
}

func drawAppIcon(_ c: CGContext, _ s: CGFloat) {
    let inset = s * 0.098
    let shape = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let radius = shape.width * 0.2237
    let path = CGPath(roundedRect: shape, cornerWidth: radius, cornerHeight: radius, transform: nil)

    // 柔和的投影
    c.saveGState()
    c.setShadow(offset: CGSize(width: 0, height: -s * 0.012), blur: s * 0.03, color: CGColor(gray: 0, alpha: 0.28))
    c.addPath(path)
    c.setFillColor(CGColor(red: 0.32, green: 0.31, blue: 0.80, alpha: 1))
    c.fillPath()
    c.restoreGState()

    // 渐变底色
    c.saveGState()
    c.addPath(path)
    c.clip()
    let colors =
        [
            CGColor(red: 0.50, green: 0.49, blue: 0.96, alpha: 1),
            CGColor(red: 0.27, green: 0.26, blue: 0.76, alpha: 1),
        ] as CFArray
    let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1])!
    c.drawLinearGradient(
        gradient, start: CGPoint(x: shape.minX, y: shape.maxY), end: CGPoint(x: shape.maxX, y: shape.minY), options: [])
    c.restoreGState()

    drawBars(
        c, in: shape, color: CGColor(gray: 1, alpha: 1),
        barWidth: shape.width * 0.082, gap: shape.width * 0.062, maxHeight: shape.height * 0.5)
}

func drawTrayIcon(_ c: CGContext, _ s: CGFloat) {
    let rect = CGRect(x: 0, y: 0, width: s, height: s)
    drawBars(c, in: rect, color: CGColor(gray: 0, alpha: 1), barWidth: s * 0.115, gap: s * 0.085, maxHeight: s * 0.74)
}

let args = CommandLine.arguments
guard args.count >= 2 else {
    FileHandle.standardError.write("usage: make-icons <output dir>\n".data(using: .utf8)!)
    exit(1)
}
let outDir = URL(fileURLWithPath: args[1])
let iconset = outDir.appendingPathComponent("icon.iconset")
try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)

let entries: [(String, Int)] = [
    ("icon_16x16.png", 16), ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32), ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128), ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256), ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512), ("icon_512x512@2x.png", 1024),
]
for (name, size) in entries {
    try renderPNG(size: size, draw: drawAppIcon).write(to: iconset.appendingPathComponent(name))
}
try renderPNG(size: 512, draw: drawAppIcon).write(to: outDir.appendingPathComponent("icon.png"))
try renderPNG(size: 18, draw: drawTrayIcon).write(to: outDir.appendingPathComponent("trayTemplate.png"))
try renderPNG(size: 36, draw: drawTrayIcon).write(to: outDir.appendingPathComponent("trayTemplate@2x.png"))
print("图标已生成")
