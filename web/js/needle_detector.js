'use strict';

/**
 * Phát hiện kim châm cứu theo HÌNH DẠNG (không phụ thuộc màu) bằng OpenCV.js.
 *
 * Ý tưởng: kim là vật mảnh, thẳng và dựng đứng so với mặt da.
 *   1. Ảnh xám → top-hat + black-hat: giữ lại các cấu trúc mảnh (sáng hoặc tối hơn nền),
 *      bỏ các mảng lớn và các mép bậc thang (mép bàn, mép mô hình da).
 *   2. Ngưỡng theo thống kê ảnh → HoughLinesP: tìm các đoạn thẳng.
 *   3. Chỉ giữ đoạn đủ dốc (≥ minIncline so với phương ngang); mỗi đoạn là một "hạt giống".
 *   4. Từ mỗi hạt giống dò dọc hai phía theo từng mặt cắt ngang trên ảnh gốc (không qua ngưỡng nhị phân):
 *      bám cả cán lẫn thân kim rất mảnh, từ đỉnh cán tới điểm cuối nhìn thấy được (mũi kim khi kim
 *      còn ở ngoài, hoặc điểm kim đâm vào da khi đã châm), rồi khớp một đường thẳng.
 *   5. Chọn ứng viên dài, liền mạch và THẲNG nhất (ưu tiên gần vị trí/hướng cũ và đi qua điểm châm).
 *      Mép ngón tay (bậc thang một phía) và nếp gấp ngón tay (cong) bị loại ở bước này.
 */
const clamp8 = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

class NeedleDetector {
  /**
   * @param {object} opts
   * @param {number} opts.minIncline - góc tối thiểu so với phương ngang (độ) để coi là kim
   */
  constructor(opts = {}) {
    this.minIncline = opts.minIncline ?? 45;
    this.kernelFrac  = opts.kernelFrac  ?? 0.07;   // bề rộng kernel so với bề rộng ảnh (phải lớn hơn bề dày cán kim)
    this.minContrast = opts.minContrast ?? 10;     // chênh lệch tối thiểu so với nền (0–255)
    this.sigma       = opts.sigma       ?? 1.5;    // ngưỡng = trung bình + sigma × độ lệch chuẩn
    this._kernel = null;
    this._kSize  = 0;
  }

  /**
   * @param   {HTMLCanvasElement} canvas
   * @param   {object} [opts]
   * @param   {[number,number]|null} opts.hint   - đỉnh kim ở khung trước (pixel canvas)
   * @param   {[number,number]|null} opts.hintDir - hướng kim ở khung trước (vector đơn vị, hướng xuống)
   * @param   {number}               opts.hintLen - chiều dài kim trên ảnh ở khung trước (pixel canvas)
   * @param   {[number,number]|null} opts.skin   - điểm châm trên da (pixel canvas)
   * @param   {number[]|null}        opts.region - [x0, y0, x1, y1] vùng khoanh (pixel canvas)
   * @param   {number}               opts.scale  - pixel canvas trên 1 pixel khung gốc (để mẫu đốc kim đúng cỡ khi zoom)
   * @param   {boolean}              opts.learn  - ghi nhớ mẫu đốc kim từ kết quả của khung này (nếu tìm thấy)
   * @returns {{found, top, bottom, incline, lengthPx, tip, tipOk}}
   *   tip = điểm cuối nhìn thấy của cây kim; tipOk = đoạn cuối đúng là thân kim mảnh (đáng tin)
   *   tipEdge = điểm cuối nằm sát chỗ nền đổi màu hẳn (xem _tipAtEdge) → có thể chưa phải mũi kim thật
   */
  detect(canvas, { hint = null, hintDir = null, hintLen = 0, skin = null, region = null, scale = 1, learn = false } = {}) {
    const result = { found: false, top: null, bottom: null, incline: 90, lengthPx: 0, tip: null, tipOk: false };
    const mats = [];
    const M = m => { mats.push(m); return m; };

    try {
      const W = canvas.width, H = canvas.height;
      let X0 = 0, Y0 = 0, X1 = W, Y1 = H;
      if (region) {
        X0 = Math.max(0, Math.floor(region[0])); Y0 = Math.max(0, Math.floor(region[1]));
        X1 = Math.min(W, Math.ceil(region[2]));  Y1 = Math.min(H, Math.ceil(region[3]));
        if (X1 - X0 < 8 || Y1 - Y0 < 8) return result;      // vùng nằm ngoài khung hiện tại
      }

      const src = M(canvas.data ? cv.matFromImageData(canvas) : cv.imread(canvas));   // RGBA

      // ── Kim có đốc sơn màu (đầu xanh da trời + cán xanh lá): bám theo màu, chắc chắn nhất ──
      const col = this._colorNeedle(src, [X0, Y0, X1, Y1], hint, hintDir);
      if (col) {
        this.colorHits = Math.min(30, (this.colorHits || 0) + 1);
        if (this.colorHits >= 8) this.colorLock = true;
        Object.assign(result, col);
        if (learn) result.learned = true;
        return result;
      }
      this.colorHits = 0;
      if (this.colorLock) return result;     // đã khoá theo màu: không thấy màu thì báo mất dấu, không đoán bừa
      const roiRect = new cv.Rect(X0, Y0, X1 - X0, Y1 - Y0);
      const planes  = M(new cv.MatVector());
      cv.split(src, planes);

      // Cấu trúc mảnh hơn kernel (kim, cán kim) được giữ lại; mảng lớn và mép bậc thang bị loại.
      // Tính trên từng kênh màu rồi lấy lớn nhất: kim khác nền về màu vẫn nổi lên dù độ sáng gần bằng nhau.
      const k    = this._getKernel(Math.max(9, Math.round(W * this.kernelFrac) | 1));
      const resp = M(cv.Mat.zeros(roiRect.height, roiRect.width, cv.CV_8UC1));
      const work = M(new cv.Mat()), th = M(new cv.Mat()), bh = M(new cv.Mat());
      for (let c = 0; c < 3; c++) {
        const plane = planes.get(c);
        const view  = plane.roi(roiRect);
        cv.GaussianBlur(view, work, new cv.Size(3, 3), 0);
        cv.morphologyEx(work, th, cv.MORPH_TOPHAT,   k);
        cv.morphologyEx(work, bh, cv.MORPH_BLACKHAT, k);
        cv.max(th, resp, resp);
        cv.max(bh, resp, resp);
        view.delete(); plane.delete();
      }

      const mean = M(new cv.Mat()), std = M(new cv.Mat());
      cv.meanStdDev(resp, mean, std);
      // Chặn trên để vài vật tương phản mạnh trong khung không đẩy ngưỡng vượt quá kim.
      const thr = clamp8(mean.doubleAt(0, 0) + this.sigma * std.doubleAt(0, 0), this.minContrast, 30);
      const bin = M(new cv.Mat());
      cv.threshold(resp, bin, thr, 255, cv.THRESH_BINARY);

      const lines  = M(new cv.Mat());
      const minLen = Math.max(14, Math.round(0.04 * H));
      cv.HoughLinesP(bin, lines, 1, Math.PI / 180, 18, minLen, 5);

      // ── Lọc đoạn đủ dốc ──
      const sinMin = Math.sin(this.minIncline * Math.PI / 180);
      const segs = [];
      const n = Math.min(lines.rows, 500), LD = lines.data32S;      // lấy mảng một lần (xem _colorNeedle)
      for (let i = 0; i < n; i++) {
        let x1 = LD[i * 4]     + X0, y1 = LD[i * 4 + 1] + Y0;
        let x2 = LD[i * 4 + 2] + X0, y2 = LD[i * 4 + 3] + Y0;
        if (y2 < y1) { [x1, x2] = [x2, x1]; [y1, y2] = [y2, y1]; }   // (x1,y1) là đầu trên
        const len = Math.hypot(x2 - x1, y2 - y1);
        if (len < 1) continue;
        const ux = (x2 - x1) / len, uy = (y2 - y1) / len;            // hướng xuống
        if (uy < sinMin) continue;
        segs.push({ x1, y1, x2, y2, len, ux, uy, mx: (x1 + x2) / 2, my: (y1 + y2) / 2 });
      }

      // ── Kiểm chứng từng ứng viên bằng cách dò mặt cắt trên ảnh gốc ──
      // Đoạn Hough chỉ là "hạt giống". Kim thật là một vệt mảnh HAI PHÍA đều là nền, thẳng tắp và dài;
      // mép ngón tay là bậc thang một phía (bị loại ở mặt cắt), nếp gấp giữa các ngón thì cong và ngắn.
      segs.sort((a, b) => b.len - a.len);
      const diag = Math.hypot(W, H);
      const minExtent = Math.max(24, 0.07 * H);
      const bounds = [X0, Y0, X1, Y1];
      let best = null, bestScore = 0;
      const tried = [];
      const sigHw = this.sig && !learn ? this.sig.hwSrc * (scale || 1) : 0;   // bề rộng cán kim đã khoá (pixel canvas)

      // Hạt giống đầu tiên: vị trí và hướng kim ở khung trước (nếu có) — giữ được kim khi tay làm mất đoạn Hough.
      const seeds = [...segs.slice(0, 8), ...this._scanSeeds(src, bounds, sinMin)];
      if (hint && hintDir) {
        const L = Math.max(0.08 * H, hintLen || 0);          // cả chiều dài kim ở khung trước
        seeds.unshift({ mx: hint[0] + hintDir[0] * L / 2, my: hint[1] + hintDir[1] * L / 2, ux: hintDir[0], uy: hintDir[1], len: L });
      }
      for (const seed of seeds) {
        // Bỏ hạt giống nằm trên một trục đã dò (cùng một vật).
        if (tried.some(q => Math.abs(q.dir[0] * seed.uy - q.dir[1] * seed.ux) < 0.1 &&
              Math.abs((seed.mx - q.top[0]) * q.dir[1] - (seed.my - q.top[1]) * q.dir[0]) < 4)) continue;
        // Dò từ nhiều điểm xuất phát dọc hạt giống: điểm rơi vào chỗ kim lẫn với ngón tay sẽ dò hỏng,
        // điểm rơi vào đoạn kim nổi rõ trên nền sẽ cho cả cây kim. Giữ kết quả tốt nhất.
        const half = (seed.len || 0) / 2;
        let tr = null, trQ = 0;
        for (const f of half > 12 ? [0, -0.85, 0.85, -0.6, 0.6, -0.3, 0.3] : [0]) {
          const c = this._trace(src, [seed.mx + seed.ux * half * f, seed.my + seed.uy * half * f], [seed.ux, seed.uy], bounds);
          if (!c || c.rms > 1.5 || c.cover < 0.5) continue;
          const q = c.len * c.cover / (1 + c.rms * c.rms);
          if (q > trQ) { trQ = q; tr = c; }
        }
        if (!tr) continue;
        tried.push(tr);
        if (tr.len < minExtent || tr.dir[1] < sinMin) continue;
        if (sigHw) {
          if (tr.handleW < 0.5 * sigHw - 1 || tr.handleW > 1.8 * sigHw + 1) continue;      // không phải cây kim đã khoá
          if (hint && hintDir) {
            const lat = Math.abs((tr.top[0] - hint[0]) * hintDir[1] - (tr.top[1] - hint[1]) * hintDir[0]);
            const ang = Math.abs(tr.dir[0] * hintDir[1] - tr.dir[1] * hintDir[0]);
            if (lat > Math.max(4, 1.5 * sigHw) || ang > 0.14) continue;                   // lệch khỏi trục kim cũ
          }
        }

        let score = tr.len * tr.cover * tr.dir[1] * tr.dir[1] / (1 + tr.rms * tr.rms);   // dài, liền, thẳng, dựng đứng
        if (hint) {
          const d = Math.hypot(tr.top[0] - hint[0], tr.top[1] - hint[1]) / (0.10 * diag);
          score /= 1 + d * d;
        }
        if (hintDir) {
          const c = Math.abs(tr.dir[0] * hintDir[1] - tr.dir[1] * hintDir[0]) / 0.2;      // lệch hướng ~12° → giảm nửa
          score /= 1 + c * c;
        }
        if (skin) {
          // Trục kim kéo dài phải đi gần điểm châm và đỉnh kim phải ở phía trên mặt da.
          const lat = Math.abs((skin[0] - tr.top[0]) * tr.dir[1] - (skin[1] - tr.top[1]) * tr.dir[0]);
          const q = lat / (0.08 * diag);
          score /= 1 + q * q;
          if (tr.top[1] > skin[1]) score *= 0.05;
        }
        if (score > bestScore) { bestScore = score; best = tr; }
      }
      if (!best) return result;

      result.found    = true;
      result.top      = best.top;
      result.bottom   = best.end;
      result.dir      = best.dir;
      result.lengthPx = best.len;
      result.incline  = Math.atan2(Math.abs(best.dir[1]), Math.abs(best.dir[0])) * 180 / Math.PI;
      result.tip      = best.end;
      result.tipOk    = best.ok;
      result.tipEdge  = this._tipAtEdge(src, best.end, best.dir);
      result.quality  = { cover: best.cover, rms: best.rms, handleW: best.handleW, endW: best.endW };
      if (learn) result.learned = this._learn(src, best.top, best.dir, best.handleW, scale);

    } catch (e) {
      console.error('NeedleDetector.detect error:', e);
    } finally {
      mats.forEach(m => { try { if (m && !m.isDeleted?.()) m.delete(); } catch (_) {} });
    }
    return result;
  }

  /**
   * Hạt giống không phụ thuộc Hough: quét các hàng ngang cách đều, tìm điểm là "vệt mảnh" (khác nền ở cả
   * hai bên), rồi thử các hướng quanh phương thẳng đứng để lấy hướng mà vệt kéo dài rõ nhất.
   * Kim rõ nhưng ngưỡng nhị phân/Hough bỏ sót (nền thay đổi, kim hơi nhoè) vẫn được tìm thấy ở bước này.
   */
  _scanSeeds(src, bounds, sinMin) {
    const d = src.data, W = src.cols, H = src.rows;
    const [X0, Y0, X1, Y1] = bounds;
    const T = this.minContrast * 0.8 * 4;                  // theo đơn vị của lum (tổng trọng số 4)
    const val = (x, y, c) => { const j = (y * W + x) * 4; return c ? 4 * (d[j] - d[j + 2]) : d[j] + 2 * d[j + 1] + d[j + 2]; };
    const ridge = (x, y) => {
      if (x < 7 || y < 0 || x >= W - 7 || y >= H) return 0;
      let best = 0;
      for (let c = 0; c < 2; c++) {
        const v = val(x, y, c);
        for (const k of [3, 6]) {
          const l = val(x - k, y, c), r = val(x + k, y, c);
          if (Math.sign(l - v) === Math.sign(r - v)) best = Math.max(best, Math.min(Math.abs(l - v), Math.abs(r - v)));
        }
      }
      return best;
    };
    const angles = [];
    for (let a = -45; a <= 45; a += 5) {
      const dx = Math.sin(a * Math.PI / 180), dy = Math.cos(a * Math.PI / 180);
      if (dy >= sinMin - 1e-6) angles.push([dx, dy]);
    }
    const cands = [];
    const stepY = Math.max(6, Math.round(0.035 * H));
    for (let y = Math.max(Y0, 14) + (stepY >> 1); y < Math.min(Y1, H - 14); y += stepY) {
      for (let x = Math.max(X0, 8); x < Math.min(X1, W - 8); x++) {
        const s0 = ridge(x, y);
        if (s0 < T || s0 < ridge(x - 1, y) || s0 <= ridge(x + 1, y)) continue;     // cực đại cục bộ theo x
        let bestS = 0, bestA = null;
        for (const [dx, dy] of angles) {
          let sum = 0, hits = 0;
          for (let j = -12; j <= 12; j += 2) {
            const px = Math.round(x + dx * j), py = Math.round(y + dy * j);
            // cho lệch ±1 px vì hướng thử thô 5°
            const v = Math.max(ridge(px, py), ridge(px - 1, py), ridge(px + 1, py));
            if (v >= T) { sum += v; hits++; }
          }
          if (hits >= 11 && sum > bestS) { bestS = sum; bestA = [dx, dy]; }
        }
        if (bestA) cands.push({ mx: x, my: y, ux: bestA[0], uy: bestA[1], s: bestS });
      }
    }
    cands.sort((a, b) => b.s - a.s);
    return cands.slice(0, 16);
  }

  /**
   * Dò cả cây kim theo các mặt cắt ngang trục, từ một điểm trên kim đi về hai phía.
   * Mỗi mặt cắt: trừ nền từng kênh màu (nội suy giữa hai mép mặt cắt), lấy độ lệch màu so với nền,
   * tìm vệt lệch, đo tâm và bề rộng. Vệt chạm mép mặt cắt (mép ngón tay, bóng đổ, mảng lớn) bị loại.
   * Sau đó khớp đường thẳng bền vững (bỏ các điểm bị mép ngón tay kéo lệch), rồi kéo dài đường thẳng
   * xuống dưới để nối với đoạn thân kim mảnh nằm phía dưới ngón tay nếu cán kim bị tay che.
   * @returns {{top, end, dir, len, cover, rms, handleW, endW, ok}|null}  top = đầu trên, end = đầu dưới
   */
  _trace(src, mid, u, bounds) {
    const d = src.data, W = src.cols, H = src.rows;
    const m   = Math.max(8, Math.round(this._kSize * 0.6));   // nửa bề rộng mặt cắt
    const N   = 2 * m + 1;
    const thr = this.minContrast * 0.8;
    const maxW = Math.max(6, Math.round(N * 0.4));       // bề rộng lớn nhất còn coi là cán kim
    const gapSmall = Math.max(5, Math.round(0.02 * H)); // khe hở thường (lóe sáng trên thân kim)
    const prof = new Float32Array(N), prof2 = new Float32Array(N), dev = new Float32Array(N);

    const pass = (mid, ux, uy, drift, search0, tS = 0, oS = 0) => {
      const nx = uy, ny = -ux;
      const slice = (t, oc, search) => {
        // Hai kênh: độ sáng, và sắc đỏ (R − B). Kim thép xám trước ngón tay gần như cùng độ sáng với da
        // nhưng khác hẳn về sắc đỏ, nên kênh thứ hai giữ được kim khi nó nằm trước bàn tay.
        for (let i = 0; i < N; i++) {
          let sum = 0, rb = 0;
          for (let k = -1; k <= 1; k++) {
            const x = Math.round(mid[0] + ux * (t + k) + nx * (oc + i - m));
            const y = Math.round(mid[1] + uy * (t + k) + ny * (oc + i - m));
            if (x < 0 || y < 0 || x >= W || y >= H) return null;
            const j = (y * W + x) * 4;
            sum += d[j] + 2 * d[j + 1] + d[j + 2];
            rb  += d[j] - d[j + 2];
          }
          prof[i] = sum / 12; prof2[i] = rb / 3;
        }
        let ip = -1, p = 0, ch = prof;
        for (const pr of [prof, prof2]) {
          const bl = (pr[0] + pr[1] + pr[2]) / 3, br = (pr[N - 1] + pr[N - 2] + pr[N - 3]) / 3;
          for (let i = 0; i < N; i++) {
            const e = pr[i] - (bl + (br - bl) * i / (N - 1));
            if (Math.abs(i - m) <= search && Math.abs(e) > Math.abs(p)) { p = e; ip = i; ch = pr; }
          }
        }
        if (ip < 0 || Math.abs(p) < thr) return null;
        {
          const bl = (ch[0] + ch[1] + ch[2]) / 3, br = (ch[N - 1] + ch[N - 2] + ch[N - 3]) / 3;
          // Mép ngón tay là một BẬC THANG (hai bên là hai nền khác nhau): so với đường nội suy nó cũng tạo ra
          // một "đỉnh" cao bằng nửa bậc. Vệt kim thật phải nổi rõ hơn hẳn độ chênh giữa hai nền.
          if (Math.abs(p) < 0.8 * Math.abs(br - bl)) return null;
          for (let i = 0; i < N; i++) dev[i] = ch[i] - (bl + (br - bl) * i / (N - 1));
        }
        const half = Math.abs(p) * 0.5, sg = Math.sign(p);
        let i0 = ip, i1 = ip;
        while (i0 > 0     && dev[i0 - 1] * sg > half) i0--;
        while (i1 < N - 1 && dev[i1 + 1] * sg > half) i1++;
        if (i0 <= 2 || i1 >= N - 3) return null;          // vệt chạm mép → không phải vật mảnh
        if (i1 - i0 + 1 > maxW) return null;              // quá rộng so với một cây kim
        let sw = 0, sx = 0;
        for (let i = i0; i <= i1; i++) { sw += dev[i] * sg; sx += dev[i] * sg * i; }
        return { o: oc + sx / sw - m, w: i1 - i0 + 1 };
      };

      const first = slice(tS, Math.round(oS), search0);
      if (!first) return null;
      const walk = sgn => {
        const pts = [];
        let oc = first.o, gap = 0;
        for (let k = 1; gap <= gapSmall; k++) {
          const t = tS + sgn * k;
          const px = mid[0] + ux * t, py = mid[1] + uy * t;
          if (px < bounds[0] || py < bounds[1] || px >= bounds[2] || py >= bounds[3]) break;
          const r = slice(t, Math.round(oc), 3);
          if (!r) { gap++; continue; }
          gap = 0;
          oc += clamp8(r.o - oc, -drift, drift);
          pts.push([t, r.o, r.w]);
        }
        return pts;
      };
      const up = walk(-1), down = walk(+1);
      return [...up.reverse(), [tS, first.o, first.w], ...down];        // theo t tăng dần (trên → dưới)
    };

    // Khớp đường thẳng o = a + b·t, lặp lại sau khi bỏ điểm lệch xa (bị mép ngón tay kéo).
    const fit = pts => {
      let use = pts, a = 0, b = 0;
      for (let it = 0; it < 4; it++) {
        let st = 0, so = 0, stt = 0, sto = 0;
        for (const [t, o] of use) { st += t; so += o; stt += t * t; sto += t * o; }
        const n = use.length, den = n * stt - st * st;
        b = den > 1e-6 ? (n * sto - st * so) / den : 0; a = (so - b * st) / n;
        const res = pts.map(q => Math.abs(q[1] - (a + b * q[0]))).sort((x, y) => x - y);
        const lim = Math.max(1, 2 * res[res.length >> 1]);
        const next = pts.filter(q => Math.abs(q[1] - (a + b * q[0])) <= lim);
        if (next.length < 12 || next.length === use.length) { use = next.length >= 12 ? next : use; break; }
        use = next;
      }
      let ss = 0;
      for (const [t, o] of use) { const e = o - (a + b * t); ss += e * e; }
      // Tham số lấy từ các điểm tin cậy; phạm vi (hai đầu kim) giữ mọi điểm lệch ≤ 3 px để không cắt cụt.
      return { a, b, inl: pts.filter(q => Math.abs(q[1] - (a + b * q[0])) <= 3), rms: Math.sqrt(ss / use.length) };
    };

    const tol = Math.max(3, Math.round(this._kSize * 0.3));
    const p1 = pass(mid, u[0], u[1], 0.35, tol);
    if (!p1 || p1.length < 12) return null;
    const f1 = fit(p1);
    let pts = f1.inl;
    const pct = (arr, q) => { const s = [...arr].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

    // Nối qua chỗ bị che (ngón tay cầm kim): đi tiếp theo đúng đường thẳng đã khớp về CẢ HAI phía, tìm một
    // đoạn vệt mảnh dài ≥ 12 điểm nằm đúng trên đường kéo dài (thân kim dưới ngón tay, hoặc cán kim nhô lên
    // trên ngón tay), rồi dò kỹ đoạn đó và ghép vào nếu thẳng hàng, cùng hướng.
    const lineO = t => f1.a + f1.b * t;
    const nx = u[1], ny = -u[0];
    const val = (x, y, c) => { const j = (Math.round(y) * W + Math.round(x)) * 4; return c ? 4 * (d[j] - d[j + 2]) : d[j] + 2 * d[j + 1] + d[j + 2]; };
    const ridge = (x, y) => {                              // vệt mảnh: khác hẳn nền ở cả hai bên (độ sáng hoặc sắc đỏ)
      let best = 0;
      for (let c = 0; c < 2; c++) {
        const v = val(x, y, c);
        for (const k of [3, 6]) {
          const l = val(x - nx * k, y - ny * k, c), r = val(x + nx * k, y + ny * k, c);
          if (Math.sign(l - v) === Math.sign(r - v)) best = Math.max(best, Math.min(Math.abs(l - v), Math.abs(r - v)));
        }
      }
      return best;
    };
    let bridged = false;
    const bridge = sgn => {
      const tFrom = sgn > 0 ? pts[pts.length - 1][0] : pts[0][0];
      let run = [], bestRun = null;
      const close = () => { if (run.length >= 12 && (!bestRun || run.length > bestRun.length)) bestRun = run; };
      for (let k = 1; ; k++) {
        const t = tFrom + sgn * k, o0 = lineO(t), win = Math.round(2 + 0.04 * k);
        const cx = mid[0] + u[0] * t + nx * o0, cy = mid[1] + u[1] * t + ny * o0;
        if (cx < bounds[0] + win + 7 || cy < bounds[1] + 1 || cx >= bounds[2] - win - 7 || cy >= bounds[3] - 1) break;
        let hit = null, bestC = thr * 4;
        for (let o = -win; o <= win; o++) {
          const c = ridge(cx + nx * o, cy + ny * o);
          if (c > bestC) { bestC = c; hit = o0 + o; }
        }
        const last = run[run.length - 1];
        if (hit !== null && (!last || (Math.abs(t - last[0]) <= gapSmall && Math.abs(hit - last[1]) <= 2))) run.push([t, hit]);
        else { close(); run = hit !== null ? [[t, hit]] : []; }
      }
      close();
      if (!bestRun) return;
      const midRun = bestRun[bestRun.length >> 1];
      const seg = pass(mid, u[0], u[1], 0.35, 2, midRun[0], midRun[1]);
      if (!seg || seg.length < 12) return;
      const fs2 = fit(seg);
      if (fs2.rms > 1.2 || Math.abs(fs2.b - f1.b) > 0.07) return;                    // phải thẳng và cùng hướng (lệch < 4°)
      if (Math.abs(fs2.a + fs2.b * midRun[0] - lineO(midRun[0])) > 2 + 0.04 * Math.abs(midRun[0] - tFrom)) return;
      const extra = fs2.inl.filter(q => sgn > 0 ? q[0] > tFrom : q[0] < tFrom);
      if (extra.length < 12) return;
      pts = sgn > 0 ? [...pts, ...extra] : [...extra, ...pts];
      bridged = true;
    };
    bridge(+1);
    bridge(-1);

    const f2 = bridged ? fit(pts) : f1;
    if (bridged) pts = f2.inl;
    const n = pts.length, t0 = pts[0][0], t1 = pts[n - 1][0];
    const at = t => [mid[0] + u[0] * t + nx * (f2.a + f2.b * t), mid[1] + u[1] * t + ny * (f2.a + f2.b * t)];
    const top = at(t0), end = at(t1);
    const len = Math.hypot(end[0] - top[0], end[1] - top[1]);
    if (len < 1) return null;

    const handleW = pct(pts.slice(0, Math.max(4, Math.ceil(n * 0.4))).map(q => q[2]), 0.75);   // cán kim ở phần trên
    const endW  = pct(pts.slice(-8).map(q => q[2]), 0.5);
    const cover = Math.min(1, n / Math.max(1, t1 - t0 + 1));
    // Đoạn cuối (10% chiều dài) phải liền mạch thì điểm cuối mới đáng tin.
    const tailFrom = t1 - Math.max(8, 0.1 * len);
    const tail = pts.filter(q => q[0] >= tailFrom).length / (t1 - tailFrom + 1);
    // Độ thẳng và độ liền tính trên đoạn đã dò trực tiếp; đoạn nối qua chỗ che không làm giảm điểm.
    const span1 = f1.inl[f1.inl.length - 1][0] - f1.inl[0][0] + 1;
    return {
      top, end, len, rms: f1.rms, handleW, endW, bridged,
      cover: Math.min(1, f1.inl.length / span1),
      dir: [(end[0] - top[0]) / len, (end[1] - top[1]) / len],
      // Điểm cuối đáng tin khi đoạn cuối liền mạch và mảnh hẳn so với cán (đúng là thân kim).
      ok: tail >= 0.8 && f2.rms < 1.5 && endW <= Math.max(2, 0.6 * handleW) && (bridged || cover >= 0.75),
    };
  }

  /**
   * Khoá nhận diện vào cây kim đã ghi nhớ: lưu bề rộng cán kim (pixel khung gốc). Khi đã khoá:
   *  - chỉ nhận vật có bề rộng cán gần đúng cây kim đó (loại mép và nếp ngón tay, vốn rộng hơn hẳn);
   *  - đang bám kim thì chỉ nhận ứng viên nằm trên đúng trục kim cũ (kim chỉ trượt dọc trục khi châm),
   *    không bao giờ nhảy sang một vật song song bên cạnh.
   */
  _learn(src, top, dir, handleW, scale) {
    if (!(handleW > 0)) return false;
    this.sig = { hwSrc: handleW / (scale || 1) };
    return true;
  }
  forget() { this.sig = null; this.colorLock = false; this.colorHits = 0; }
  get locked() { return !!this.sig || !!this.colorLock; }
  get colorLocked() { return !!this.colorLock; }

  /**
   * Tìm kim có đốc sơn màu: đầu tròn xanh da trời (đỉnh kim) + cán xanh lá.
   * Hai màu này khác hẳn da, tay, nền đen, nền trắng và mặt bàn gỗ (đã đo trên ảnh thật), nên không bị
   * nhầm sang ngón tay. Trục kim lấy từ hình dạng vệt màu (phân tích thành phần chính), đỉnh kim là điểm
   * cao nhất của phần xanh da trời dọc theo trục; sau đó dò tiếp thân kim thép bên dưới để lấy điểm cuối.
   * @returns kết quả giống detect() hoặc null nếu không thấy vệt màu nào hợp lệ
   */
  _colorNeedle(src, bounds, hint, hintDir) {
    const d = src.data, W = src.cols, H = src.rows;
    const [X0, Y0, X1, Y1] = bounds, w = X1 - X0, h = Y1 - Y0;
    if (w < 8 || h < 8) return null;
    // Phân loại điểm ảnh theo HSV (thang OpenCV: H 0–180).
    const cls = new Uint8Array(w * h);
    let nBlue = 0;
    for (let y = 0; y < h; y++) {
      let j = ((Y0 + y) * W + X0) * 4;
      for (let x = 0; x < w; x++, j += 4) {
        const r = d[j], g = d[j + 1], b = d[j + 2];
        const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        const c = mx - mn;
        if (mx < 45 || c * 255 < 60 * mx) continue;      // quá tối hoặc quá nhạt màu
        let hue;
        if (mx === r) hue = 30 * (g - b) / c; else if (mx === g) hue = 60 + 30 * (b - r) / c; else hue = 120 + 30 * (r - g) / c;
        if (hue < 0) hue += 180;
        if (hue >= 92 && hue <= 114 && mx >= 70 && c * 255 >= 90 * mx) { cls[y * w + x] = 1; nBlue++; }
        else if (hue >= 42 && hue <= 88) cls[y * w + x] = 2;
      }
    }
    if (nBlue < 4) return null;

    // Gom vùng liền (cho phép khe hở nhỏ giữa đầu xanh dương và cán xanh lá) bằng OpenCV.
    const mask = new cv.Mat(h, w, cv.CV_8UC1), lab = new cv.Mat(), stats = new cv.Mat(), cent = new cv.Mat();
    const k = cv.Mat.ones(3, 3, cv.CV_8U);
    let best = null;
    try {
      // Lấy mảng dữ liệu MỘT lần: trong OpenCV.js mỗi lần đọc mat.data lại tạo một đối tượng mới,
      // đọc trong vòng lặp 200 nghìn điểm ảnh làm mỗi khung chậm thêm hàng chục ms.
      const md = mask.data;
      for (let i = 0; i < cls.length; i++) md[i] = cls[i] ? 255 : 0;
      cv.dilate(mask, mask, k);
      const n = cv.connectedComponentsWithStats(mask, lab, stats, cent, 8, cv.CV_32S);
      const L = lab.data32S;
      // Thống kê từng vùng trên các điểm có màu thật (không tính phần nở ra do dilate).
      const acc = Array.from({ length: n }, () => ({ nb: 0, ng: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0 }));
      for (let i = 0; i < cls.length; i++) {
        if (!cls[i]) continue;
        const a = acc[L[i]], x = i % w, y = (i / w) | 0;
        if (cls[i] === 1) a.nb++; else a.ng++;
        a.sx += x; a.sy += y; a.sxx += x * x; a.syy += y * y; a.sxy += x * y;
      }
      const diag = Math.hypot(W, H);
      for (let lb = 1; lb < n; lb++) {
        const a = acc[lb], N = a.nb + a.ng;
        if (a.nb < 4 || N < 12) continue;
        const cx = a.sx / N, cy = a.sy / N;
        const vxx = a.sxx / N - cx * cx, vyy = a.syy / N - cy * cy, vxy = a.sxy / N - cx * cy;
        const tr = vxx + vyy, det = vxx * vyy - vxy * vxy, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
        const l1 = tr / 2 + disc, l2 = Math.max(0.25, tr / 2 - disc);
        let ux = vxy, uy = l1 - vxx;
        if (Math.abs(ux) + Math.abs(uy) < 1e-9) { ux = vxx >= vyy ? 1 : 0; uy = vxx >= vyy ? 0 : 1; }
        let un = Math.hypot(ux, uy); ux /= un; uy /= un;
        if (uy < 0) { ux = -ux; uy = -uy; }
        const elong = Math.sqrt(l1 / l2);
        const rod = elong >= 3;
        // Vệt quá ngắn (chỉ thấy đầu tròn): hướng lấy theo khung trước, hoặc coi như dựng đứng.
        if (!rod) { if (hintDir) { ux = hintDir[0]; uy = hintDir[1]; } else { ux = 0; uy = 1; } }
        if (uy < Math.sin(this.minIncline * Math.PI / 180)) continue;
        let score = N * Math.min(elong, 12);
        const gx = X0 + cx, gy = Y0 + cy;
        if (hint) {
          const dd = Math.hypot(gx - hint[0], gy - hint[1]) / (0.15 * diag);
          score /= 1 + dd * dd;
        }
        if (!best || score > best.score) best = { lb, score, cx, cy, ux, uy, N, rod };
      }
      if (!best) return null;
      // Đỉnh kim = điểm cao nhất (dọc theo trục) của phần xanh da trời; đáy phần sơn = điểm thấp nhất.
      let tMin = Infinity, tMax = -Infinity;
      for (let i = 0; i < cls.length; i++) {
        if (!cls[i] || L[i] !== best.lb) continue;
        const x = i % w, y = (i / w) | 0, t = (x - best.cx) * best.ux + (y - best.cy) * best.uy;
        if (cls[i] === 1 && t < tMin) tMin = t;
        if (t > tMax) tMax = t;
      }
      best.tMin = tMin; best.tMax = tMax;
    } finally { mask.delete(); lab.delete(); stats.delete(); cent.delete(); k.delete(); }

    const { cx, cy, tMin, tMax, N } = best;
    let { ux, uy } = best;
    const top = [X0 + cx + ux * tMin, Y0 + cy + uy * tMin];
    const handleEnd = [X0 + cx + ux * tMax, Y0 + cy + uy * tMax];
    const handleW = Math.max(1, N / Math.max(1, tMax - tMin));

    // Thân kim thép bên dưới phần sơn: dò tiếp để lấy điểm cuối nhìn thấy (mũi kim / điểm đâm vào da).
    let end = null, tipOk = false, q = { cover: 1, rms: 0, handleW, endW: 0 };
    // Ngón tay có thể che ngay dưới phần sơn → thử thêm các điểm xuất phát thấp hơn dọc trục.
    const okTr = c => c && Math.abs(c.dir[0] * uy - c.dir[1] * ux) < 0.14 &&
      Math.abs((top[0] - c.end[0]) * c.dir[1] - (top[1] - c.end[1]) * c.dir[0]) < Math.max(4, 2 * handleW) &&
      (c.end[0] - handleEnd[0]) * ux + (c.end[1] - handleEnd[1]) * uy > 0;
    let tr = null;
    for (const k0 of [Math.max(4, handleW * 1.5), 0.08 * H, 0.16 * H, 0.25 * H]) {
      const px = handleEnd[0] + ux * k0, py = handleEnd[1] + uy * k0;
      if (px < 0 || py < 0 || px >= W || py >= H) break;
      const c = this._trace(src, [px, py], [ux, uy], [0, 0, W, H]);
      if (!okTr(c)) continue;
      // Ưu tiên lần dò tới được mũi kim thật (đoạn cuối mảnh), rồi tới lần dò đi xa nhất.
      const far = (c.end[0] - handleEnd[0]) * ux + (c.end[1] - handleEnd[1]) * uy;
      if (!tr || (c.ok && !tr.ok) || (c.ok === tr.ok && far > tr.far)) { tr = c; tr.far = far; }
      if (tr.ok) break;
    }
    if (tr) {
      end = tr.end; tipOk = tr.ok;
      q = { cover: tr.cover, rms: tr.rms, handleW, endW: tr.endW };
      // Trục dài từ đỉnh tới điểm cuối cho hướng chính xác hơn trục của riêng phần sơn.
      const dx = end[0] - top[0], dy = end[1] - top[1], dn = Math.hypot(dx, dy);
      if (dn > 2 * (tMax - tMin)) { ux = dx / dn; uy = dy / dn; }
    }
    const bottom = end || handleEnd;
    return {
      found: true, color: true, top, dir: [ux, uy], bottom, tip: end, tipOk,
      tipEdge: !!end && this._tipAtEdge(src, end, [ux, uy]),
      lengthPx: Math.hypot(bottom[0] - top[0], bottom[1] - top[1]),
      incline: Math.atan2(Math.abs(uy), Math.abs(ux)) * 180 / Math.PI,
      quality: q,
    };
  }

  /**
   * Nền hai bên trục kim ngay TRÊN và ngay DƯỚI điểm cuối có khác hẳn nhau không?
   * Mũi kim chạm da thì trên và dưới đều là da. Nếu điểm cuối rơi đúng ranh giới hai nền (ví dụ thanh đen
   * phía sau mô hình → da hồng) thì nhiều khả năng thân kim còn đi tiếp nhưng chìm vào màu nền mới.
   */
  _tipAtEdge(src, end, dir) {
    const d = src.data, W = src.cols, H = src.rows, u = H / 640;
    const nx = dir[1], ny = -dir[0];
    const mean = (t0, t1) => {
      const c = [0, 0, 0]; let n = 0;
      for (let t = t0 * u; t <= t1 * u; t++) for (const side of [-1, 1]) for (let o = 8 * u; o <= 16 * u; o++) {
        const x = Math.round(end[0] + dir[0] * t + nx * side * o), y = Math.round(end[1] + dir[1] * t + ny * side * o);
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const j = (y * W + x) * 4;
        c[0] += d[j]; c[1] += d[j + 1]; c[2] += d[j + 2]; n++;
      }
      return n ? c.map(v => v / n) : null;
    };
    // Sát mép dưới khung nhìn: kim bị khung zoom cắt ngang, chưa phải mũi kim.
    if (end[1] > H - 1 - Math.max(4, 6 * u)) return true;
    const a = mean(-24, -8), b = mean(8, 24);
    return !!a && !!b && Math.max(...a.map((v, i) => Math.abs(v - b[i]))) > 45;
  }

  dispose() {
    if (this._kernel) { this._kernel.delete(); this._kernel = null; }
  }

  _getKernel(size) {
    if (!this._kernel || this._kSize !== size) {
      if (this._kernel) this._kernel.delete();
      this._kernel = cv.Mat.ones(size, size, cv.CV_8U);
      this._kSize  = size;
    }
    return this._kernel;
  }
}
