import AppKit

let destination = URL(fileURLWithPath: CommandLine.arguments[1])
let representations = [
    ("icp4", 16), ("icp5", 32), ("icp6", 64), ("ic07", 128), ("ic08", 256),
    ("ic09", 512), ("ic10", 1024), ("ic11", 32), ("ic12", 64), ("ic13", 256),
    ("ic14", 512)
]

func lengthBytes(_ length: Int) -> Data {
    var value = UInt32(length).bigEndian
    return withUnsafeBytes(of: &value) { Data($0) }
}
let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
let gradient = CGGradient(
    colorsSpace: colorSpace,
    colors: [
        CGColor(srgbRed: 82 / 255, green: 100 / 255, blue: 238 / 255, alpha: 1),
        CGColor(srgbRed: 51 / 255, green: 65 / 255, blue: 200 / 255, alpha: 1)
    ] as CFArray,
    locations: [0, 1]
)!

var icon = Data()
for (type, pixels) in representations {
    let bitmap = CGContext(
        data: nil, width: pixels, height: pixels, bitsPerComponent: 8,
        bytesPerRow: pixels * 4, space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    )!
    bitmap.scaleBy(x: CGFloat(pixels) / 1024, y: CGFloat(pixels) / 1024)
    let square = CGRect(x: 92, y: 92, width: 840, height: 840)
    bitmap.saveGState()
    bitmap.addPath(CGPath(roundedRect: square, cornerWidth: 190, cornerHeight: 190, transform: nil))
    bitmap.clip()
    bitmap.drawLinearGradient(
        gradient, start: CGPoint(x: 135, y: 890), end: CGPoint(x: 889, y: 134),
        options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
    )
    bitmap.restoreGState()

    let faces: [[CGPoint]] = [
        [CGPoint(x: 306, y: 622), CGPoint(x: 512, y: 731), CGPoint(x: 718, y: 622),
         CGPoint(x: 512, y: 513), CGPoint(x: 306, y: 622)],
        [CGPoint(x: 306, y: 513), CGPoint(x: 512, y: 404), CGPoint(x: 718, y: 513)],
        [CGPoint(x: 306, y: 404), CGPoint(x: 512, y: 295), CGPoint(x: 718, y: 404)]
    ]
    bitmap.setStrokeColor(CGColor(gray: 1, alpha: 1))
    bitmap.setLineWidth(46)
    bitmap.setLineCap(.round)
    bitmap.setLineJoin(.round)
    for face in faces {
        bitmap.addLines(between: face)
        bitmap.strokePath()
    }

    let png = NSBitmapImageRep(cgImage: bitmap.makeImage()!).representation(using: .png, properties: [:])!
    icon.append(Data(type.utf8))
    icon.append(lengthBytes(png.count + 8))
    icon.append(png)
}

var file = Data("icns".utf8)
file.append(lengthBytes(icon.count + 8))
file.append(icon)
try file.write(to: destination)
