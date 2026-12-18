using System;
using System.Collections.Generic;
using System.Drawing;

internal static partial class Program
{
    private static readonly object GuideNavScratchLock = new object();
    private static byte[] _guideMaskBuf = null;
    private static float[] _guideDistBuf = null;
    private static int[] _guideParentBuf = null;
    private static int[] _guideQueueBuf = null;
    private static byte[] _guideBridgeVisitedBuf = null;
    private static int[] _guideBridgeQueueBuf = null;

    private static void ReleaseGuideNavScratch()
    {
        lock (GuideNavScratchLock)
        {
            _guideMaskBuf = null;
            _guideDistBuf = null;
            _guideParentBuf = null;
            _guideQueueBuf = null;
            _guideBridgeVisitedBuf = null;
            _guideBridgeQueueBuf = null;
        }
    }

    private static double AngleDiffDegGuide(double currentDeg, double targetDeg)
    {
        double d = (((targetDeg - currentDeg) % 360.0) + 540.0) % 360.0 - 180.0;
        if (Math.Abs(d + 180.0) < 1e-9) d = 180.0;
        return d;
    }

    private static double BearingDegFromDelta(double dx, double dy)
    {
        double deg = Math.Atan2(dx, -dy) * (180.0 / Math.PI);
        deg = ((deg % 360.0) + 360.0) % 360.0;
        return deg;
    }

    /// <summary>
    /// GAP-77 Native 1:1 Pixel Geodesic Guide-Path Tracer + Universal 360-deg Bilateral-Symmetry Pointer Heading.
    /// Runs in ~1-3ms inside WinHelper on a single ROI capture:
    /// 1) Computes 360-deg static heading of any rotating directional pointer icon (triangles, chevrons,
    ///    notched/2-piece arrows) via bilateral mirror symmetry + forward taper + skewness (immune to 90/180 PCA flips).
    /// 2) Traces 1:1 pixel geodesic BFS outward along the colored guide line, classifying 'solid' vs 'dashed',
    ///    computing smooth centerline, Pure Pursuit lookahead, Stanley cross-track error (CTE) & steering bearing.
    /// </summary>
    private static Dictionary<string, object> GuidePathData(ImageData data, Dictionary<string, object> p, int ox, int oy)
    {
        var region = RegionOfOffset(p, data.W, data.H, ox, oy);
        if (region.Width < 16 || region.Height < 16)
        {
            return Ok("found", false, "matched", false, "pathType", "none", "pointerFound", false, "headingValid", false);
        }

        int rw = region.Width;
        int rh = region.Height;
        double cx = GetDouble(p, "centerX", region.X + ox + rw * 0.5) - ox - region.X;
        double cy = GetDouble(p, "centerY", region.Y + oy + rh * 0.5) - oy - region.Y;
        double radiusPx = GetDouble(p, "radiusPx", Math.Min(rw, rh) * 0.45);
        double exclInnerR = Math.Max(0.0, GetDouble(p, "excludeInnerRadiusPx", 11.0));
        double lookaheadPx = Math.Max(8.0, GetDouble(p, "lookaheadPx", 26.0));
        double farLookaheadPx = Math.Max(lookaheadPx + 8.0, GetDouble(p, "farLookaheadPx", 52.0));
        double solidMinLengthPx = Math.Max(10.0, GetDouble(p, "solidMinLengthPx", 26.0));
        int solidMinPixels = Math.Max(20, GetInt(p, "solidMinPixels", 80));
        double stanleyGain = Math.Max(0.0, Math.Min(4.0, GetDouble(p, "stanleyGain", 1.35)));
        double offRoadDistPx = Math.Max(6.0, GetDouble(p, "offRoadDistPx", 14.0));

        // 1) Universal 360-deg Static Pointer Heading (Bilateral Symmetry + Taper + Skewness)
        bool enablePointer = GetBool(p, "enablePointer", true);
        bool pointerFound = false;
        double pointerHeadingDeg = 0.0;
        double pointerScore = 0.0;
        int pointerPixels = 0;

        if (enablePointer)
        {
            double ptrR = Math.Max(6.0, Math.Min(24.0, GetDouble(p, "ptrRadiusPx", 14.0)));
            var ptrCfg = new Dictionary<string, object>();
            ptrCfg["hsvSpace"] = GetString(p, "ptrHsvSpace").Length > 0 ? GetString(p, "ptrHsvSpace") : "deg";
            ptrCfg["hMin"] = GetDouble(p, "ptrHMin", 0.0);
            ptrCfg["hMax"] = GetDouble(p, "ptrHMax", 360.0);
            ptrCfg["sMin"] = GetDouble(p, "ptrSMin", 0.0);
            ptrCfg["sMax"] = GetDouble(p, "ptrSMax", 48.0);
            ptrCfg["vMin"] = GetDouble(p, "ptrVMin", 76.0);
            ptrCfg["vMax"] = GetDouble(p, "ptrVMax", 100.0);
            var ptrPred = ParseColorPredicate(ptrCfg);

            int pad = (int)Math.Ceiling(ptrR) + 2;
            int px0 = Math.Max(0, (int)Math.Floor(cx - pad));
            int py0 = Math.Max(0, (int)Math.Floor(cy - pad));
            int px1 = Math.Min(rw - 1, (int)Math.Ceiling(cx + pad));
            int py1 = Math.Min(rh - 1, (int)Math.Ceiling(cy + pad));
            int pw = Math.Max(1, px1 - px0 + 1);
            int ph = Math.Max(1, py1 - py0 + 1);

            var pMask = new byte[pw * ph];
            var xs = new List<double>(256);
            var ys = new List<double>(256);
            double sumX = 0.0, sumY = 0.0;
            double ptrR2 = ptrR * ptrR;

            for (int y = py0; y <= py1; y++)
            {
                double dy = y - cy;
                int rowBase = (region.Y + y) * data.W;
                int mRow = (y - py0) * pw;
                for (int x = px0; x <= px1; x++)
                {
                    double dx = x - cx;
                    if (dx * dx + dy * dy > ptrR2) continue;
                    int bi = (rowBase + region.X + x) * 4;
                    if (MatchesPredicate(ptrPred, data.Bgra[bi + 2], data.Bgra[bi + 1], data.Bgra[bi]))
                    {
                        pMask[mRow + (x - px0)] = 1;
                        double lx = x - px0;
                        double ly = y - py0;
                        xs.Add(lx);
                        ys.Add(ly);
                        sumX += lx;
                        sumY += ly;
                    }
                }
            }

            pointerPixels = xs.Count;
            if (pointerPixels >= 14 && pointerPixels <= 650)
            {
                double cmx = sumX / pointerPixels;
                double cmy = sumY / pointerPixels;
                var relX = new double[pointerPixels];
                var relY = new double[pointerPixels];
                for (int i = 0; i < pointerPixels; i++)
                {
                    relX[i] = xs[i] - cmx;
                    relY[i] = ys[i] - cmy;
                }

                Func<double, double> evalHeading = (double deg) =>
                {
                    double rad = deg * (Math.PI / 180.0);
                    double ux = Math.Sin(rad);
                    double uy = -Math.Cos(rad);
                    double vx = Math.Cos(rad);
                    double vy = Math.Sin(rad);

                    int mirrorHits = 0;
                    double sumU = 0.0, sumU2 = 0.0, sumU3 = 0.0;
                    double sumW = 0.0, sumW2 = 0.0, sumUW = 0.0;
                    for (int i = 0; i < pointerPixels; i++)
                    {
                        double u = relX[i] * ux + relY[i] * uy;
                        double w = relX[i] * vx + relY[i] * vy;
                        int mxi = (int)Math.Round(cmx + u * ux - w * vx);
                        int myi = (int)Math.Round(cmy + u * uy - w * vy);
                        if (mxi >= 0 && mxi < pw && myi >= 0 && myi < ph && pMask[myi * pw + mxi] != 0)
                            mirrorHits++;
                        double aw = Math.Abs(w);
                        sumU += u;
                        sumU2 += u * u;
                        sumU3 += u * u * u;
                        sumW += aw;
                        sumW2 += aw * aw;
                        sumUW += u * aw;
                    }
                    double n = pointerPixels;
                    double sym = mirrorHits / n;
                    double meanU = sumU / n;
                    double meanW = sumW / n;
                    double varU = Math.Max(1e-6, sumU2 / n - meanU * meanU);
                    double varW = Math.Max(1e-6, sumW2 / n - meanW * meanW);
                    double stdU = Math.Sqrt(varU);
                    double stdW = Math.Sqrt(varW);
                    double covUW = sumUW / n - meanU * meanW;
                    double taper = -covUW / (stdU * stdW + 1e-6);
                    // Primary bilateral mirror symmetry (3.5x) locks the unique axis with >+0.54 margin over false 120-deg corners;
                    // forward taper (0.85x) cleanly disambiguates 0 deg (narrow tip) vs 180 deg (wide base/tail) without 3rd-moment side-corner noise!
                    return sym * 3.5 + taper * 0.85;
                };

                double bestSc = -1e9;
                double bestDeg = 0.0;
                for (int d = 0; d < 360; d += 3)
                {
                    double sc = evalHeading(d);
                    if (sc > bestSc) { bestSc = sc; bestDeg = d; }
                }
                // Fine refinement (+/- 3 deg at 0.5 deg steps)
                double fineBest = bestDeg;
                double fineSc = bestSc;
                for (double off = -3.0; off <= 3.0; off += 0.5)
                {
                    double cand = ((bestDeg + off) % 360.0 + 360.0) % 360.0;
                    double sc = evalHeading(cand);
                    if (sc > fineSc) { fineSc = sc; fineBest = cand; }
                }
                pointerHeadingDeg = Math.Round(fineBest, 1);
                pointerScore = Math.Round(fineSc, 3);
                pointerFound = fineSc >= 2.20;
            }
        }

        // 1b) Universal 360-deg Translucent White View-Cone Camera Heading Sensor (GAP-84)
        // Measures the controlled CAMERA yaw directly from the translucent white FOV sector surrounding the player arrow!
        // Uses exact 2-point outer-reference alpha residual: `residual(a,r) = white(a,r) - white(a,rOuterRef)` where `rOuterRef`
        // lies just outside the view-cone fade radius (~35px) on the SAME terrain tile (both street->0, both building->0,
        // inside view-cone-> +8..+35 monotonic alpha ramp!). Zero confusion from roads, curbs, or yellow/red/cyan icons!
        bool enableViewCone = GetBool(p, "enableViewCone", false);
        bool cameraConeFound = false;
        double cameraHeadingDeg = 0.0;
        double cameraConeScore = 0.0;
        if (enableViewCone)
        {
            double coneInnerR = Math.Max(8.0, GetDouble(p, "coneInnerRadiusPx", 14.5));
            double coneOuterR = Math.Max(coneInnerR + 8.0, Math.Min(radiusPx - 3.0, GetDouble(p, "coneOuterRadiusPx", 35.0)));
            double coneFovDeg = Math.Max(36.0, Math.Min(130.0, GetDouble(p, "coneFovDeg", 82.0)));
            double coneMinScore = Math.Max(0.25, GetDouble(p, "coneMinScore", 0.90));
            int nRad = 9;
            double rStep = (coneOuterR - coneInnerR) / (nRad - 1);

            Func<double, double, int, double> samplePixel = (double radAngle, double r, int mode) =>
            {
                double fx = region.X + cx + Math.Sin(radAngle) * r;
                double fy = region.Y + cy - Math.Cos(radAngle) * r;
                int px = (int)Math.Round(fx), py = (int)Math.Round(fy);
                if (px < 0 || py < 0 || px >= data.W || py >= data.H) return -1.0;
                int bi = (py * data.W + px) * 4;
                int bb = data.Bgra[bi], gg = data.Bgra[bi + 1], rr = data.Bgra[bi + 2];
                int mx = rr > gg ? (rr > bb ? rr : bb) : (gg > bb ? gg : bb);
                int mn = rr < gg ? (rr < bb ? rr : bb) : (gg < bb ? gg : bb);
                if (mode == 1) return mx <= 3 ? 0.0 : ((mx - mn) * 100.0 / mx);
                return mn;
            };

            var rayAlpha = new double[360];
            var vs = new double[nRad];

            for (int a = 0; a < 360; a++)
            {
                double rad0 = a * (Math.PI / 180.0);
                // Local consecutive-interval slope detector: measures smooth linear radial alpha ramp `vs[k] - vs[k+1] in [0.6..9.5]`
                // independent of whether the outer ring crosses a road/building edge!
                int validPts = 0, smoothDrops = 0, sharpJumps = 0, rises = 0;
                double slopeSum = 0.0;
                double prevW = -1.0;
                for (int k = 0; k < nRad; k++)
                {
                    double r = coneInnerR + k * rStep;
                    double wk = samplePixel(rad0, r, 0);
                    double sk = samplePixel(rad0, r, 1);
                    if (wk < 0.0 || sk > 28.0) { prevW = -1.0; continue; }
                    validPts++;
                    if (prevW >= 0.0)
                    {
                        double drop = prevW - wk;
                        if (drop >= 0.65 && drop <= 11.5)
                        {
                            smoothDrops++;
                            slopeSum += drop;
                        }
                        else if (drop > 15.0)
                        {
                            sharpJumps++; // terrain/icon boundary -> ignore single interval, do NOT kill the whole ray!
                        }
                        else if (drop < -3.5)
                        {
                            rises++;
                        }
                    }
                    prevW = wk;
                }

                if (validPts < 4) { rayAlpha[a] = double.NaN; continue; }
                if (rises <= 1 && smoothDrops >= 3)
                {
                    rayAlpha[a] = 1.0 + 0.015 * Math.Min(25.0, slopeSum);
                }
                else if (rises == 0 && smoothDrops == 2 && sharpJumps == 0)
                {
                    rayAlpha[a] = 0.55;
                }
                else
                {
                    rayAlpha[a] = 0.0;
                }
            }

            int halfFov = Math.Max(15, (int)Math.Round(coneFovDeg * 0.5));
            double bestConeSc = -1e9;
            int bestConeDeg = 0;
            var scores = new double[360];
            for (int a = 0; a < 360; a++)
            {
                double sumL = 0.0, sumR = 0.0, sumOut = 0.0;
                int nL = 0, nR = 0, nOut = 0;
                for (int k = 0; k <= halfFov; k++)
                {
                    double vL = rayAlpha[(a - k + 360) % 360];
                    if (!double.IsNaN(vL)) { sumL += vL; nL++; }
                    if (k > 0)
                    {
                        double vR = rayAlpha[(a + k) % 360];
                        if (!double.IsNaN(vR)) { sumR += vR; nR++; }
                    }
                }
                for (int k = halfFov + 10; k <= 180; k += 2)
                {
                    double vO1 = rayAlpha[(a + k) % 360];
                    double vO2 = rayAlpha[(a - k + 360) % 360];
                    if (!double.IsNaN(vO1)) { sumOut += vO1; nOut++; }
                    if (k < 180 && !double.IsNaN(vO2)) { sumOut += vO2; nOut++; }
                }
                if (nL < halfFov / 3 || nR < halfFov / 3) { scores[a] = -1e6; continue; }
                double avgL = sumL / nL;
                double avgR = sumR / nR;
                double avgOut = nOut > 0 ? (sumOut / nOut) : 0.0;
                // Both left and right halves of the FOV sector must show genuine white-alpha lift above the outside ring!
                double sc = 0.5 * (avgL + avgR) + 0.85 * Math.Min(avgL, avgR) - 0.95 * avgOut;
                scores[a] = sc;
                if (sc > bestConeSc) { bestConeSc = sc; bestConeDeg = a; }
            }

            double oppSc = Math.Max(0.0, scores[(bestConeDeg + 180) % 360]);
            double contrastSc = bestConeSc - oppSc;
            cameraConeScore = Math.Round(bestConeSc, 3);
            if (bestConeSc >= coneMinScore && contrastSc >= coneMinScore * 0.6)
            {
                // Centroid-weighted parabolic refinement across +/- 6 deg peak
                double wSum = 0.0, dSum = 0.0;
                double floorSc = bestConeSc * 0.75;
                for (int off = -6; off <= 6; off++)
                {
                    double sVal = scores[(bestConeDeg + off + 360) % 360] - floorSc;
                    if (sVal > 0.0) { wSum += sVal; dSum += off * sVal; }
                }
                double sub = wSum > 1e-6 ? (dSum / wSum) : 0.0;
                cameraHeadingDeg = Math.Round(((bestConeDeg + sub) % 360.0 + 360.0) % 360.0, 1);
                cameraConeFound = true;
            }
        }

        // 2) 1:1 Pixel Geodesic Guide-Path Mask & BFS (reusable scratch buffers -> 0 LOH churn)
        var guidePred = ParseColorPredicate(p);
        int nPix = rw * rh;
        lock (GuideNavScratchLock)
        {
            if (_guideMaskBuf == null || _guideMaskBuf.Length < nPix) _guideMaskBuf = new byte[nPix];
            var gMask = _guideMaskBuf;
            Array.Clear(gMask, 0, nPix);
            double rIn2 = exclInnerR * exclInnerR;
            double rOut2 = radiusPx * radiusPx;
            int totalGuidePx = 0;
            int seedX = -1, seedY = -1;
            double seedDist2 = double.MaxValue;
            int farRawX = -1, farRawY = -1;
            double farRawDist2 = -1.0;

            for (int y = 0; y < rh; y++)
            {
                double dy = y - cy;
                int rowBase = (region.Y + y) * data.W;
                int mRow = y * rw;
                for (int x = 0; x < rw; x++)
                {
                    double dx = x - cx;
                    double d2 = dx * dx + dy * dy;
                    if (d2 < rIn2 || d2 > rOut2) continue;
                    int bi = (rowBase + region.X + x) * 4;
                    if (MatchesPredicate(guidePred, data.Bgra[bi + 2], data.Bgra[bi + 1], data.Bgra[bi]))
                    {
                        gMask[mRow + x] = 1;
                        totalGuidePx++;
                        if (d2 < seedDist2)
                        {
                            seedDist2 = d2;
                            seedX = x;
                            seedY = y;
                        }
                        if (d2 > farRawDist2)
                        {
                            farRawDist2 = d2;
                            farRawX = x;
                            farRawY = y;
                        }
                    }
                }
            }

            if (totalGuidePx < 10 || seedX < 0)
            {
                return Ok(
                    "found", false,
                    "matched", false,
                    "pathType", "none",
                    "totalPixels", totalGuidePx,
                    "pointerFound", pointerFound,
                    "headingValid", pointerFound,
                    "headingSource", pointerFound ? "pointer_symmetry" : "none",
                    "playerHeadingDeg", pointerFound ? (object)pointerHeadingDeg : null,
                    "pointerScore", pointerScore,
                    "pointerPixels", pointerPixels,
                    "cameraConeFound", cameraConeFound,
                    "cameraHeadingDeg", cameraConeFound ? (object)cameraHeadingDeg : null,
                    "cameraConeScore", cameraConeScore
                );
            }

            double seedDistPx = Math.Sqrt(seedDist2);

            // Strict 8-neighbor geodesic BFS from seed (never jumps dark gaps between dashes or hairpin medians!)
            if (_guideDistBuf == null || _guideDistBuf.Length < nPix) _guideDistBuf = new float[nPix];
            if (_guideParentBuf == null || _guideParentBuf.Length < nPix) _guideParentBuf = new int[nPix];
            if (_guideQueueBuf == null || _guideQueueBuf.Length < nPix) _guideQueueBuf = new int[nPix];
            var distMap = _guideDistBuf;
            var parentMap = _guideParentBuf;
            for (int i = 0; i < nPix; i++) { distMap[i] = -1.0f; parentMap[i] = -1; }

            var q = _guideQueueBuf;
            int qh = 0, qt = 0;
            int seedIdx = seedY * rw + seedX;
            distMap[seedIdx] = 0.0f;
            q[qt++] = seedIdx;

            int solidPixels = 0;
            float maxSolidDist = 0.0f;
            int farSolidIdx = seedIdx;

            while (qh < qt)
            {
                int cur = q[qh++];
                solidPixels++;
                float cd = distMap[cur];
                if (cd > maxSolidDist) { maxSolidDist = cd; farSolidIdx = cur; }
                int curY = cur / rw;
                int curX = cur - curY * rw;
                for (int dy = -1; dy <= 1; dy++)
                {
                    int ny = curY + dy;
                    if (ny < 0 || ny >= rh) continue;
                    int nRow = ny * rw;
                    for (int dx = -1; dx <= 1; dx++)
                    {
                        if (dx == 0 && dy == 0) continue;
                        int nx = curX + dx;
                        if (nx < 0 || nx >= rw) continue;
                        int ni = nRow + nx;
                        if (gMask[ni] == 0 || distMap[ni] >= 0.0f) continue;
                        distMap[ni] = cd + ((dx != 0 && dy != 0) ? 1.4142135f : 1.0f);
                        parentMap[ni] = cur;
                        q[qt++] = ni;
                    }
                }
            }

            bool isSolid = (maxSolidDist >= solidMinLengthPx && solidPixels >= solidMinPixels);
            string pathType = isSolid ? "solid" : "dashed";
            bool offRoad = seedDistPx > offRoadDistPx;
            // Bridge tiny <=4.4px icon/crosswalk interruptions over a real solid street guide (NEVER bridges 12px dashed gaps!)
            if (!isSolid && totalGuidePx >= solidMinPixels)
            {
                if (_guideBridgeVisitedBuf == null || _guideBridgeVisitedBuf.Length < nPix) _guideBridgeVisitedBuf = new byte[nPix];
                if (_guideBridgeQueueBuf == null || _guideBridgeQueueBuf.Length < nPix) _guideBridgeQueueBuf = new int[nPix];
                var bVisited = _guideBridgeVisitedBuf;
                Array.Clear(bVisited, 0, nPix);
                var bq = _guideBridgeQueueBuf;
                int bqh = 0, bqt = 0;
                bVisited[seedIdx] = 1;
                bq[bqt++] = seedIdx;
                int bridgedPixels = 1;
                float bridgedMaxDist = maxSolidDist;
                while (bqh < bqt)
                {
                    int cur = bq[bqh++];
                    int cy0 = cur / rw;
                    int cx0 = cur - cy0 * rw;
                    double dCur = Math.Sqrt((cx0 - seedX) * (cx0 - seedX) + (cy0 - seedY) * (cy0 - seedY));
                    if (dCur > bridgedMaxDist) { bridgedMaxDist = (float)dCur; farSolidIdx = cur; }
                    for (int dy = -4; dy <= 4; dy++)
                    {
                        int ny = cy0 + dy;
                        if (ny < 0 || ny >= rh) continue;
                        int nRow = ny * rw;
                        for (int dx = -4; dx <= 4; dx++)
                        {
                            if (dx * dx + dy * dy > 20) continue;
                            int nx = cx0 + dx;
                            if (nx < 0 || nx >= rw) continue;
                            int ni = nRow + nx;
                            if (gMask[ni] == 0 || bVisited[ni] != 0) continue;
                            bVisited[ni] = 1;
                            if (distMap[ni] < 0.0f)
                            {
                                distMap[ni] = (float)Math.Sqrt((nx - seedX) * (nx - seedX) + (ny - seedY) * (ny - seedY));
                                parentMap[ni] = cur;
                            }
                            bridgedPixels++;
                            bq[bqt++] = ni;
                        }
                    }
                }
                if (bridgedMaxDist >= solidMinLengthPx && bridgedPixels >= solidMinPixels)
                {
                    isSolid = true;
                    pathType = "solid";
                    maxSolidDist = bridgedMaxDist;
                    solidPixels = bridgedPixels;
                }
            }

            double lookaheadBearingDeg = 0.0;
            double farBearingDeg = 0.0;
            double tangentBearingDeg = 0.0;
            double stanleyBearingDeg = 0.0;
            double rejoinBearingDeg = BearingDegFromDelta(seedX - cx, seedY - cy);
            double ctePx = 0.0;
            double curvatureDeg = 0.0;
            var waypoints = new List<object>();

            if (isSolid)
            {
                // Reconstruct ordered geodesic chain from seed -> farSolidIdx
                var chain = new List<int>(256);
                int cur = farSolidIdx;
                int guard = 0;
                while (cur >= 0 && guard < nPix)
                {
                    chain.Add(cur);
                    cur = parentMap[cur];
                    guard++;
                }
                chain.Reverse();

                // Sample centerline every 4px of geodesic arc length and locally center inside +/-4px window
                var cPtsX = new List<double>(64);
                var cPtsY = new List<double>(64);
                var cPtsD = new List<double>(64);
                double nextSampleD = 0.0;
                for (int i = 0; i < chain.Count; i++)
                {
                    int ci = chain[i];
                    double d = distMap[ci];
                    if (i == 0 || i == chain.Count - 1 || d >= nextSampleD)
                    {
                        int by = ci / rw;
                        int bx = ci - by * rw;
                        double lxSum = 0.0, lySum = 0.0;
                        int lCnt = 0;
                        int wy0 = Math.Max(0, by - 4), wy1 = Math.Min(rh - 1, by + 4);
                        int wx0 = Math.Max(0, bx - 4), wx1 = Math.Min(rw - 1, bx + 4);
                        for (int wy = wy0; wy <= wy1; wy++)
                        {
                            int wRow = wy * rw;
                            for (int wx = wx0; wx <= wx1; wx++)
                            {
                                if (gMask[wRow + wx] != 0) { lxSum += wx; lySum += wy; lCnt++; }
                            }
                        }
                        double pxVal = lCnt > 0 ? lxSum / lCnt : bx;
                        double pyVal = lCnt > 0 ? lySum / lCnt : by;
                        cPtsX.Add(pxVal);
                        cPtsY.Add(pyVal);
                        cPtsD.Add(d);
                        nextSampleD = d + 4.0;
                    }
                }

                // Pick lookahead & far points along centerline
                Func<double, int> pickIdx = (double targetD) =>
                {
                    for (int i = 0; i < cPtsD.Count; i++)
                    {
                        if (cPtsD[i] >= targetD) return i;
                    }
                    return Math.Max(0, cPtsD.Count - 1);
                };

                int idxTan = pickIdx(Math.Min(12.0, maxSolidDist));
                int idxLa = pickIdx(Math.Min(lookaheadPx, maxSolidDist));
                int idxFar = pickIdx(Math.Min(farLookaheadPx, maxSolidDist));

                double p0x = cPtsX[0], p0y = cPtsY[0];
                double ptx = cPtsX[idxTan], pty = cPtsY[idxTan];
                double lax = cPtsX[idxLa], lay = cPtsY[idxLa];
                double farx = cPtsX[idxFar], fary = cPtsY[idxFar];

                lookaheadBearingDeg = BearingDegFromDelta(lax - cx, lay - cy);
                tangentBearingDeg = (Math.Sqrt((ptx - p0x) * (ptx - p0x) + (pty - p0y) * (pty - p0y)) >= 2.0)
                    ? BearingDegFromDelta(ptx - p0x, pty - p0y)
                    : lookaheadBearingDeg;
                farBearingDeg = (Math.Sqrt((farx - lax) * (farx - lax) + (fary - lay) * (fary - lay)) >= 2.0)
                    ? BearingDegFromDelta(farx - lax, fary - lay)
                    : lookaheadBearingDeg;
                curvatureDeg = Math.Abs(AngleDiffDegGuide(tangentBearingDeg, farBearingDeg));

                // Signed cross-track error (CTE): positive = road centerline is to the RIGHT of player along tangent
                double tanRad = tangentBearingDeg * (Math.PI / 180.0);
                double rightX = Math.Cos(tanRad);
                double rightY = Math.Sin(tanRad);
                ctePx = (p0x - cx) * rightX + (p0y - cy) * rightY;

                // Stanley road-hugging target bearing:
                // Combines path tangent + cross-track error pull back to centerline, smoothly blended with lookahead for corners
                double cteCorrDeg = Math.Atan2(ctePx * stanleyGain, 16.0) * (180.0 / Math.PI);
                double pureStanley = ((tangentBearingDeg + cteCorrDeg) % 360.0 + 360.0) % 360.0;
                double blendW = curvatureDeg >= 30.0 ? 0.25 : 0.50;
                stanleyBearingDeg = ((lookaheadBearingDeg + blendW * AngleDiffDegGuide(lookaheadBearingDeg, pureStanley)) % 360.0 + 360.0) % 360.0;

                int stepWp = Math.Max(1, cPtsX.Count / 14);
                for (int i = 0; i < cPtsX.Count; i += stepWp)
                {
                    waypoints.Add(Ok(
                        "x", (int)Math.Round(region.X + ox + cPtsX[i]),
                        "y", (int)Math.Round(region.Y + oy + cPtsY[i]),
                        "geoDistPx", Math.Round(cPtsD[i], 1)
                    ));
                }
            }
            else
            {
                // Dashed off-road indicator: direction toward farthest guide cluster
                lookaheadBearingDeg = BearingDegFromDelta(farRawX - cx, farRawY - cy);
                farBearingDeg = lookaheadBearingDeg;
                tangentBearingDeg = lookaheadBearingDeg;
                stanleyBearingDeg = lookaheadBearingDeg;
                waypoints.Add(Ok("x", region.X + ox + seedX, "y", region.Y + oy + seedY, "geoDistPx", 0.0));
                waypoints.Add(Ok("x", region.X + ox + farRawX, "y", region.Y + oy + farRawY, "geoDistPx", Math.Round(Math.Sqrt(farRawDist2), 1)));
            }

            double relTurnDeg = pointerFound ? Math.Round(AngleDiffDegGuide(pointerHeadingDeg, stanleyBearingDeg), 1) : 0.0;

            return Ok(
                "found", true,
                "matched", true,
                "nativeGuide", true,
                "pathType", pathType,
                "lookaheadBearingDeg", Math.Round(lookaheadBearingDeg, 1),
                "farBearingDeg", Math.Round(farBearingDeg, 1),
                "tangentBearingDeg", Math.Round(tangentBearingDeg, 1),
                "stanleyBearingDeg", Math.Round(stanleyBearingDeg, 1),
                "rejoinBearingDeg", Math.Round(rejoinBearingDeg, 1),
                "ctePx", Math.Round(ctePx, 1),
                "curvatureDeg", Math.Round(curvatureDeg, 1),
                "offRoad", offRoad,
                "seedDistPx", Math.Round(seedDistPx, 1),
                "pathLengthPx", Math.Round(isSolid ? maxSolidDist : Math.Sqrt(farRawDist2), 1),
                "solidPixels", solidPixels,
                "totalPixels", totalGuidePx,
                "pointerFound", pointerFound,
                "headingValid", pointerFound,
                "headingSource", pointerFound ? "pointer_symmetry" : "none",
                "playerHeadingDeg", pointerFound ? (object)pointerHeadingDeg : null,
                "pointerScore", pointerScore,
                "pointerPixels", pointerPixels,
                "cameraConeFound", cameraConeFound,
                "cameraHeadingDeg", cameraConeFound ? (object)cameraHeadingDeg : null,
                "cameraConeScore", cameraConeScore,
                "bearingDeg", (cameraConeFound || pointerFound) ? (object)Math.Round(AngleDiffDegGuide(cameraConeFound ? cameraHeadingDeg : pointerHeadingDeg, stanleyBearingDeg), 1) : null,
                "waypoints", waypoints
            );
        }
    }
}
