import math
import os
import struct
import zlib

# Colors (R, G, B, A)
BG_DARK = (20, 22, 29, 255)       # #14161D
BODY_SLATE = (35, 39, 52, 255)    # #232734
BODY_RIM = (56, 62, 82, 255)      # #383E52
RED = (224, 49, 49, 255)          # #E03131
RED_HI = (255, 107, 107, 255)     # #FF6B6B
RED_DARK = (156, 27, 27, 255)     # #9C1B1B
SCREEN_BG = (11, 13, 18, 255)     # #0B0D12
SCREEN_GLOW = (28, 34, 48, 255)   # #1C2230
GREEN_LED = (46, 204, 113, 255)   # #2ECC71
DPAD = (232, 235, 240, 255)       # #E8EBF0
DPAD_SHADE = (180, 186, 198, 255) # #B4BAC6
PILL = (92, 100, 122, 255)        # #5C647A
TRANSPARENT = (0, 0, 0, 0)


def blend(dst, src):
    sa = src[3] / 255.0
    if sa <= 0:
        return dst
    if sa >= 1:
        return src
    da = dst[3] / 255.0
    oa = sa + da * (1.0 - sa)
    if oa <= 0:
        return TRANSPARENT
    r = int(round((src[0] * sa + dst[0] * da * (1.0 - sa)) / oa))
    g = int(round((src[1] * sa + dst[1] * da * (1.0 - sa)) / oa))
    b = int(round((src[2] * sa + dst[2] * da * (1.0 - sa)) / oa))
    return (r, g, b, int(round(oa * 255.0)))


def sd_rounded_box(x, y, cx, cy, hw, hh, r):
    dx = abs(x - cx) - hw + r
    dy = abs(y - cy) - hh + r
    ox = max(dx, 0.0)
    oy = max(dy, 0.0)
    return math.hypot(ox, oy) + min(max(dx, dy), 0.0) - r


def sd_circle(x, y, cx, cy, r):
    return math.hypot(x - cx, y - cy) - r


def cov(dist, aa):
    # Anti-aliased coverage in [0, 1]
    t = 0.5 - dist / max(aa, 1e-4)
    if t <= 0.0:
        return 0.0
    if t >= 1.0:
        return 1.0
    return t


def sample_icon(x, y, scale_content=1.0, mask="rounded", size=192):
    # Normalized coordinates [-1, 1]
    nx = (x + 0.5) / size * 2.0 - 1.0
    ny = (y + 0.5) / size * 2.0 - 1.0
    aa = 2.4 / size

    px = nx / scale_content
    py = ny / scale_content

    # Background / outer mask
    if mask == "round":
        c = BG_DARK
    elif mask == "rounded":
        c = BG_DARK
    else:
        c = TRANSPARENT

    # Outer console body card (centered inside safe zone when foreground)
    body_d = sd_rounded_box(px, py, 0.0, 0.02, 0.72, 0.56, 0.16)
    a_body = cov(body_d, aa / scale_content)
    if a_body > 0:
        c = blend(c, (BODY_SLATE[0], BODY_SLATE[1], BODY_SLATE[2], int(a_body * 255)))
        # Subtle inner rim highlight at top
        rim_d = abs(body_d + 0.025) - 0.018
        a_rim = cov(rim_d, aa / scale_content) * a_body
        if a_rim > 0 and py < 0.0:
            c = blend(c, (BODY_RIM[0], BODY_RIM[1], BODY_RIM[2], int(a_rim * 190)))

    # Bold crimson top stripe across the console
    stripe_box = sd_rounded_box(px, py, 0.0, -0.05, 0.72, 0.048, 0.01)
    stripe_d = max(stripe_box, body_d + 0.01)
    a_stripe = cov(stripe_d, aa / scale_content)
    if a_stripe > 0:
        c = blend(c, (RED[0], RED[1], RED[2], int(a_stripe * 255)))

    # Recessed dark screen window at upper half
    scr_d = sd_rounded_box(px, py, 0.0, -0.29, 0.44, 0.15, 0.06)
    a_scr = cov(scr_d, aa / scale_content)
    if a_scr > 0:
        # Subtle gradient glow inside screen
        grad = max(0.0, min(1.0, (py + 0.44) / 0.30))
        sr = int(SCREEN_GLOW[0] * (1 - grad) + SCREEN_BG[0] * grad)
        sg = int(SCREEN_GLOW[1] * (1 - grad) + SCREEN_BG[1] * grad)
        sb = int(SCREEN_GLOW[2] * (1 - grad) + SCREEN_BG[2] * grad)
        c = blend(c, (sr, sg, sb, int(a_scr * 255)))

        # Crisp retro "pixel bar" motif inside screen
        bar1 = sd_rounded_box(px, py, -0.16, -0.29, 0.12, 0.032, 0.012)
        bar2 = sd_rounded_box(px, py, 0.07, -0.29, 0.05, 0.032, 0.012)
        bar3 = sd_rounded_box(px, py, 0.22, -0.29, 0.045, 0.032, 0.012)
        a_b1 = cov(bar1, aa / scale_content) * a_scr
        a_b2 = cov(bar2, aa / scale_content) * a_scr
        a_b3 = cov(bar3, aa / scale_content) * a_scr
        if a_b1 > 0:
            c = blend(c, (RED[0], RED[1], RED[2], int(a_b1 * 255)))
        if a_b2 > 0:
            c = blend(c, (240, 242, 246, int(a_b2 * 255)))
        if a_b3 > 0:
            c = blend(c, (GREEN_LED[0], GREEN_LED[1], GREEN_LED[2], int(a_b3 * 255)))

    # Green power LED on top-left bezel
    led_d = sd_circle(px, py, -0.56, -0.29, 0.036)
    a_led = cov(led_d, aa / scale_content)
    if a_led > 0:
        c = blend(c, (GREEN_LED[0], GREEN_LED[1], GREEN_LED[2], int(a_led * 255)))

    # Crisp D-Pad on lower left
    d_h = sd_rounded_box(px, py, -0.35, 0.26, 0.21, 0.072, 0.03)
    d_v = sd_rounded_box(px, py, -0.35, 0.26, 0.072, 0.21, 0.03)
    dpad_d = min(d_h, d_v)
    a_dp = cov(dpad_d, aa / scale_content)
    if a_dp > 0:
        c = blend(c, (DPAD[0], DPAD[1], DPAD[2], int(a_dp * 255)))
        # Subtle recessed center dot
        hub_d = sd_circle(px, py, -0.35, 0.26, 0.048)
        a_hub = cov(hub_d, aa / scale_content) * a_dp
        if a_hub > 0:
            c = blend(c, (DPAD_SHADE[0], DPAD_SHADE[1], DPAD_SHADE[2], int(a_hub * 220)))

    # Center SELECT / START angled pills
    p1_d = sd_rounded_box(px, py, -0.05, 0.30, 0.055, 0.022, 0.018)
    p2_d = sd_rounded_box(px, py, 0.08, 0.30, 0.055, 0.022, 0.018)
    for pd in (p1_d, p2_d):
        ap = cov(pd, aa / scale_content)
        if ap > 0:
            c = blend(c, (PILL[0], PILL[1], PILL[2], int(ap * 255)))

    # Glossy twin red B and A buttons on lower right
    for (bx, by) in ((0.27, 0.32), (0.47, 0.21)):
        shadow_d = sd_circle(px, py, bx, by + 0.028, 0.095)
        a_sh = cov(shadow_d, aa / scale_content)
        if a_sh > 0:
            c = blend(c, (RED_DARK[0], RED_DARK[1], RED_DARK[2], int(a_sh * 255)))
        btn_d = sd_circle(px, py, bx, by, 0.092)
        a_btn = cov(btn_d, aa / scale_content)
        if a_btn > 0:
            c = blend(c, (RED[0], RED[1], RED[2], int(a_btn * 255)))
            hi_d = sd_circle(px, py, bx - 0.026, by - 0.028, 0.032)
            a_hi = cov(hi_d, aa / scale_content) * a_btn
            if a_hi > 0:
                c = blend(c, (RED_HI[0], RED_HI[1], RED_HI[2], int(a_hi * 170)))

    # Apply outer icon mask
    if mask == "round":
        outer = sd_circle(nx, ny, 0.0, 0.0, 0.96)
        cov_outer = cov(outer, aa)
        c = (c[0], c[1], c[2], int(c[3] * cov_outer))
    elif mask == "rounded":
        outer = sd_rounded_box(nx, ny, 0.0, 0.0, 0.96, 0.96, 0.22)
        cov_outer = cov(outer, aa)
        c = (c[0], c[1], c[2], int(c[3] * cov_outer))

    return c


def write_png(path, width, height, rgba_rows):
    def chunk(ctype, data):
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    raw = bytearray()
    for row in rgba_rows:
        raw.append(0)  # filter type 0 (None)
        raw.extend(row)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), level=6))
        + chunk(b"IEND", b"")
    )
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)


def render_icon(path, size, scale_content, mask):
    rows = []
    for y in range(size):
        row = bytearray(size * 4)
        for x in range(size):
            r, g, b, a = sample_icon(x, y, scale_content=scale_content, mask=mask, size=size)
            idx = x * 4
            row[idx] = r
            row[idx + 1] = g
            row[idx + 2] = b
            row[idx + 3] = a
        rows.append(row)
    write_png(path, size, size, rows)


def main():
    res_dir = os.path.join("android", "app", "src", "main", "res")
    densities = {
        "mipmap-mdpi": (48, 108),
        "mipmap-hdpi": (72, 162),
        "mipmap-xhdpi": (96, 216),
        "mipmap-xxhdpi": (144, 324),
        "mipmap-xxxhdpi": (192, 432),
    }

    for folder, (legacy_sz, fg_sz) in densities.items():
        d = os.path.join(res_dir, folder)
        render_icon(os.path.join(d, "ic_launcher.png"), legacy_sz, 0.96, "rounded")
        render_icon(os.path.join(d, "ic_launcher_round.png"), legacy_sz, 0.90, "round")
        # Keep adaptive foreground centered cleanly inside the 66% safe zone
        render_icon(os.path.join(d, "ic_launcher_foreground.png"), fg_sz, 0.64, "none")
        print(f"Generated {folder}: legacy={legacy_sz}px, foreground={fg_sz}px")


if __name__ == "__main__":
    main()
