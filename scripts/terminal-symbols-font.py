# 生成手机终端的补字字体：安卓系统字体缺少 Claude Code 状态栏用的 ⏴⏵⏶⏷⏸⏹⏺（U+23F4–23FA），
# 终端里显示成方框。这里用 fontTools 画几何图形，输出 base64 写进
# apps/mobile/web/src/components/terminalSymbolsFont.ts，网页无需额外资源文件。
# 用法：python scripts/terminal-symbols-font.py
import base64
import io
import math
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

UPM = 1000
ADVANCE = 600  # 与等宽字体 0.6em 的字宽相近，WebGL 按单元格绘制，不影响列宽
CENTER_Y = 330  # 约为小写字母中线


def polygon(points):
    # TrueType 外轮廓按顺时针绘制
    pen = TTGlyphPen(None)
    pen.moveTo(points[0])
    for point in points[1:]:
        pen.lineTo(point)
    pen.closePath()
    return pen


def polygons(*shapes):
    pen = TTGlyphPen(None)
    for points in shapes:
        pen.moveTo(points[0])
        for point in points[1:]:
            pen.lineTo(point)
        pen.closePath()
    return pen


def circle(cx, cy, r, steps=32):
    # 顺时针取点（角度递减）
    return [(round(cx + r * math.cos(-2 * math.pi * i / steps)), round(cy + r * math.sin(-2 * math.pi * i / steps)))
            for i in range(steps)]


def rect(x0, y0, x1, y1):
    return [(x0, y0), (x0, y1), (x1, y1), (x1, y0)]


H = 230  # 三角形半高
glyphs = {
    0x23F4: polygon([(470, CENTER_Y - H), (130, CENTER_Y), (470, CENTER_Y + H)]),  # ⏴
    0x23F5: polygon([(130, CENTER_Y - H), (130, CENTER_Y + H), (470, CENTER_Y)]),  # ⏵
    0x23F6: polygon([(80, CENTER_Y - 170), (300, CENTER_Y + 210), (520, CENTER_Y - 170)]),  # ⏶
    0x23F7: polygon([(80, CENTER_Y + 170), (520, CENTER_Y + 170), (300, CENTER_Y - 210)]),  # ⏷
    0x23F8: polygons(rect(140, CENTER_Y - 220, 250, CENTER_Y + 220), rect(350, CENTER_Y - 220, 460, CENTER_Y + 220)),  # ⏸
    0x23F9: polygon(rect(120, CENTER_Y - 180, 480, CENTER_Y + 180)),  # ⏹
    0x23FA: polygon(circle(300, CENTER_Y, 190)),  # ⏺
}

order = ['.notdef'] + [f'uni{code:04X}' for code in glyphs]
fb = FontBuilder(UPM, isTTF=True)
fb.setupGlyphOrder(order)
fb.setupCharacterMap({code: f'uni{code:04X}' for code in glyphs})
glyf = {'.notdef': TTGlyphPen(None).glyph()}
for code, pen in glyphs.items():
    glyf[f'uni{code:04X}'] = pen.glyph()
fb.setupGlyf(glyf)
fb.setupHorizontalMetrics({name: (ADVANCE, 0) for name in order})
fb.setupHorizontalHeader(ascent=800, descent=-200)
fb.setupNameTable({'familyName': 'QN Terminal Symbols', 'styleName': 'Regular'})
fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
fb.setupPost()

buffer = io.BytesIO()
fb.font.flavor = 'woff'
fb.save(buffer)
data = base64.b64encode(buffer.getvalue()).decode('ascii')

target = Path(__file__).resolve().parent.parent / 'apps/mobile/web/src/components/terminalSymbolsFont.ts'
target.write_text(
    '// 由 scripts/terminal-symbols-font.py 生成，勿手改。\n'
    '// 补齐安卓缺字的 ⏴⏵⏶⏷⏸⏹⏺（U+23F4–23FA），Claude Code 状态栏的「⏵⏵ auto mode」等会用到。\n'
    "export const TERMINAL_SYMBOLS_FAMILY = 'QN Terminal Symbols'\n"
    "export const TERMINAL_SYMBOLS_RANGE = 'U+23F4-23FA'\n"
    f"export const TERMINAL_SYMBOLS_WOFF = '{data}'\n",
    encoding='utf-8', newline='\n')
print(f'{target} ({len(buffer.getvalue())} bytes)')
