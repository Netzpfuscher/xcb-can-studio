"use strict";

/**
 * Calculate CAN / CAN-FD bit timing (BRP, Seg1, Seg2, SJW) from CAN clock (Hz)
 * and processor hardware limits, following Elmue's CANable 2.5 manual
 * (smallest BRP that achieves target baudrate & closest sample point).
 */
function calculateBitTiming(fclkHz, targetBitrate, targetSamplePct, limits) {
  const brpMin = Math.max(1, limits?.brp_min ?? 1);
  const brpMax = Math.max(brpMin, limits?.brp_max ?? 512);
  const seg1Min = Math.max(1, limits?.seg1_min ?? 1);
  const seg1Max = Math.max(seg1Min, limits?.seg1_max ?? 256);
  const seg2Min = Math.max(1, limits?.seg2_min ?? 1);
  const seg2Max = Math.max(seg2Min, limits?.seg2_max ?? 128);
  const sjwMax = Math.max(1, limits?.sjw_max ?? 128);

  let best = null;

  for (let brp = brpMin; brp <= brpMax; brp++) {
    const exactTq = fclkHz / (brp * targetBitrate);
    const totTq = Math.round(exactTq);
    if (totTq < 1 + seg1Min + seg2Min || totTq > 1 + seg1Max + seg2Max) continue;

    const actualBaud = fclkHz / (brp * totTq);
    const baudErr = Math.abs(actualBaud - targetBitrate) / targetBitrate;
    if (baudErr > 0.015) continue; // >1.5% bitrate error unusable

    const idealBeforeSample = Math.round((totTq * targetSamplePct) / 100);
    let seg1 = idealBeforeSample - 1;
    seg1 = Math.max(seg1Min, Math.min(seg1Max, seg1));
    let seg2 = totTq - 1 - seg1;
    if (seg2 < seg2Min) {
      seg2 = seg2Min;
      seg1 = totTq - 1 - seg2;
    } else if (seg2 > seg2Max) {
      seg2 = seg2Max;
      seg1 = totTq - 1 - seg2;
    }
    if (seg1 < seg1Min || seg1 > seg1Max || seg2 < seg2Min || seg2 > seg2Max) continue;

    const actualSample = (100 * (1 + seg1)) / totTq;
    const sampleErr = Math.abs(actualSample - targetSamplePct);
    // Elmue manual: SJW = min(Segment1, Segment2) (bounded by hardware max).
    const sjw = Math.max(1, Math.min(seg1, seg2, sjwMax));

    // Score: prioritize exact baudrate, then sample point accuracy, then smallest BRP
    const score = baudErr * 10000 + sampleErr * 10 + brp * 0.001;
    if (!best || score < best.score) {
      best = {
        brp,
        seg1,
        seg2,
        sjw,
        totTq,
        actualBaud: Math.round(actualBaud),
        actualSamplePct: Math.round(actualSample * 10) / 10,
        score,
      };
    }
    // Early exit on exact match with minimal BRP
    if (baudErr === 0 && sampleErr < 0.2) break;
  }

  return best;
}

const CAN_FD_DLC_TO_LEN = [0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64];

function dlcToLen(dlc) {
  if (dlc <= 8) return Math.max(0, dlc);
  return CAN_FD_DLC_TO_LEN[dlc] ?? 64;
}

function lenToDlc(len) {
  if (len <= 8) return Math.max(0, len);
  if (len <= 12) return 9;
  if (len <= 16) return 10;
  if (len <= 20) return 11;
  if (len <= 24) return 12;
  if (len <= 32) return 13;
  if (len <= 48) return 14;
  return 15;
}

module.exports = {
  calculateBitTiming,
  dlcToLen,
  lenToDlc,
  CAN_FD_DLC_TO_LEN,
};
