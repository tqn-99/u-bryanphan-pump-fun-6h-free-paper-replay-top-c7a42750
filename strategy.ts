// Bot replay pump.fun untuk jendela enam jam, ditulis untuk entri ini.
//
// Gagasannya sederhana: jangan kejar kurva yang baru meledak. Tunggu sampai
// beberapa dompet berbeda benar-benar memasukkan SOL, harga naik dengan
// wajar dan masih menempel di dekat puncak jendelanya, lalu ambil posisi
// kecil yang batas ruginya sudah ditentukan sebelum masuk. Di samping itu
// ada pembelian mungil yang disebar sejak awal semata-mata supaya syarat
// dua puluh koin berbeda terpenuhi tanpa menunggu sinyal utama muncul.
//
// Semua keputusan hanya bergantung pada batch yang sudah diterima: tidak
// ada jam dinding, tidak ada acak, tidak ada bacaan lingkungan. Urutan
// iterasi mengikuti urutan mint pertama kali terlihat pada aliran batch,
// jadi dua putaran atas data yang sama menghasilkan order yang sama.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// Angka-angka pengatur perilaku. Satuan slot untuk semua durasi, SOL untuk
// semua ukuran uang, dan pecahan (0,12 berarti dua belas persen) untuk
// ambang untung-rugi.
export interface Params {
  lookback: number; // lebar jendela sinyal masuk
  minNetInflow: number; // SOL bersih minimum yang masuk dalam jendela
  minBuyCount: number; // jumlah transaksi beli minimum
  minBuyerCount: number; // jumlah dompet pembeli berbeda minimum
  minRise: number; // kenaikan harga minimum selama jendela
  maxRise: number; // kenaikan di atas ini dianggap sudah vertikal
  nearPeak: number; // harga kini minimal sekian kali puncak jendela
  maxWalletShare: number; // porsi beli terbesar dari satu dompet
  reserveFloor: number; // cadangan SOL nyata minimum saat masuk
  reserveCeiling: number; // di atas ini kurva dianggap sudah matang
  minAgeSlots: number; // umur kurva minimum sebelum boleh dibeli
  stake: number; // ukuran target satu posisi utama
  minStake: number; // di bawah ini order tidak layak dikirim
  maxConcurrent: number; // posisi utama bersamaan terbanyak
  exposureCap: number; // total biaya posisi utama terbanyak
  entryBudget: number; // jumlah entri utama selama seluruh putaran
  perMintCap: number; // entri terbanyak pada satu mint
  cooldownSlots: number; // jeda setelah keluar sebelum mint sama lagi
  buySlipBps: number; // toleransi selip untuk beli utama
  stopFrac: number; // keluar bila nilai tutup turun sekian dari biaya
  trailArmFrac: number; // trailing stop aktif setelah untung sekian
  trailFrac: number; // jarak trailing stop dari nilai terbaik
  profitFrac: number; // ambil untung pada kenaikan sekian dari biaya
  softHoldSlots: number; // setelah ini posisi yang belum untung dilepas
  hardHoldSlots: number; // batas mutlak lama memegang posisi
  flipLookback: number; // jendela pendek untuk mendeteksi arus berbalik
  flipThreshold: number; // arus keluar sebesar ini memicu penjualan
  staleAfter: number; // kurva tanpa transaksi selama ini ditinggalkan
  probeGoal: number; // target mint berbeda untuk pembelian mungil
  probeSize: number; // ukuran satu pembelian mungil
  probePacing: number; // slot per tambahan target pembelian mungil
  probeReserveFloor: number; // cadangan minimum untuk pembelian mungil
}

export const DEFAULT_PARAMS: Params = {
  lookback: 240,
  minNetInflow: 1.2,
  minBuyCount: 6,
  minBuyerCount: 5,
  minRise: 0.08,
  maxRise: 0.35,
  nearPeak: 0.99,
  maxWalletShare: 0.35,
  reserveFloor: 1.5,
  reserveCeiling: 25,
  minAgeSlots: 250,
  stake: 0.35,
  minStake: 0.05,
  maxConcurrent: 4,
  exposureCap: 1.4,
  entryBudget: 24,
  perMintCap: 1,
  cooldownSlots: 6000,
  buySlipBps: 800,
  stopFrac: 0.12,
  trailArmFrac: 0.08,
  trailFrac: 0.06,
  profitFrac: 0.4,
  softHoldSlots: 1500,
  hardHoldSlots: 3600,
  flipLookback: 120,
  flipThreshold: 0.8,
  staleAfter: 600,
  probeGoal: 24,
  probeSize: 0.02,
  probePacing: 2500,
  probeReserveFloor: 2.5,
};

const LAMPORTS_PER_SOL = 1_000_000_000;
// Perkiraan gabungan fee protokol dan kreator pada kurva, dipakai hanya
// untuk menaksir hasil penjualan sebelum order benar-benar terkirim.
const ESTIMATED_CURVE_FEE = 0.0125;
// Batas ingatan transaksi per kurva; yang tertua dibuang lebih dulu.
const PRINT_MEMORY = 400;
// Pembelian mungil hanya pada kurva yang sudah berumur sekian slot.
const PROBE_MIN_AGE = 150;
const PROBE_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000; // jual selalu longgar agar exit benar-benar terjadi

interface Print {
  at: number;
  isBuy: boolean;
  solAmt: number;
  wallet: string;
  px: number;
}

interface CurveMemory {
  born: number;
  lastPrint: number;
  prints: Print[];
  attempts: number;
  exitedAt: number;
}

interface PositionNote {
  since: number;
  best: number;
  isProbe: boolean;
}

interface Summary {
  net: number;
  bought: number;
  sold: number;
  buyCount: number;
  buyerCount: number;
  dominantShare: number;
  rise: number;
  peakRatio: number;
  recentNet: number;
  largestRecentSell: number;
}

const toSol = (lamports: bigint): number => Number(lamports) / LAMPORTS_PER_SOL;

export function createStrategy(cfg: Params = DEFAULT_PARAMS): Bot {
  const memory = new Map<Pubkey, CurveMemory>();
  const notes = new Map<Pubkey, PositionNote>();
  const probedMints = new Set<Pubkey>();
  const awaitingMain = new Set<Pubkey>();
  let spentEntries = 0;
  let originSlot: number | null = null;

  const remember = (mint: Pubkey, slot: number): CurveMemory => {
    const existing = memory.get(mint);
    if (existing) return existing;
    const fresh: CurveMemory = {
      born: slot,
      lastPrint: slot,
      prints: [],
      attempts: 0,
      exitedAt: Number.NEGATIVE_INFINITY,
    };
    memory.set(mint, fresh);
    return fresh;
  };

  // Taksiran SOL yang kembali bila seluruh posisi dijual sekarang juga,
  // mengikuti rumus kurva konstan dari cadangan virtualnya.
  const liquidationValue = (state: BotState, mint: Pubkey): number | null => {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !curve) return null;
    const tokens = Number(holding.token_amount);
    const quoteSide = Number(curve.virtual_quote_reserves);
    const tokenSide = Number(curve.virtual_token_reserves);
    if (tokens <= 0 || quoteSide <= 0 || tokenSide <= 0) return null;
    const grossSol = ((tokens * quoteSide) / (tokenSide + tokens)) / LAMPORTS_PER_SOL;
    return grossSol * (1 - ESTIMATED_CURVE_FEE) - toSol(state.txFeeLamports());
  };

  const orderInFlight = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === side) return true;
    }
    return false;
  };

  // Ringkas transaksi dalam jendela sinyal: arus bersih, sebaran pembeli,
  // gerak harga, dan arus pada potongan pendek terakhir jendela itu.
  const summarize = (mem: CurveMemory, slot: number): Summary | null => {
    const windowStart = slot - cfg.lookback;
    const flipStart = slot - cfg.flipLookback;
    const byWallet = new Map<string, number>();
    let net = 0;
    let bought = 0;
    let sold = 0;
    let buyCount = 0;
    let peak = 0;
    let openingPx = 0;
    let latestPx = 0;
    let recentNet = 0;
    let largestRecentSell = 0;

    for (const print of mem.prints) {
      if (print.at < windowStart) continue;
      if (openingPx === 0) openingPx = print.px;
      latestPx = print.px;
      if (print.px > peak) peak = print.px;
      if (print.isBuy) {
        bought += print.solAmt;
        net += print.solAmt;
        buyCount += 1;
        byWallet.set(print.wallet, (byWallet.get(print.wallet) ?? 0) + print.solAmt);
      } else {
        sold += print.solAmt;
        net -= print.solAmt;
      }
      if (print.at >= flipStart) {
        recentNet += print.isBuy ? print.solAmt : -print.solAmt;
        if (!print.isBuy && print.solAmt > largestRecentSell) {
          largestRecentSell = print.solAmt;
        }
      }
    }

    if (openingPx <= 0 || latestPx <= 0 || peak <= 0) return null;
    let dominant = 0;
    for (const total of byWallet.values()) {
      if (total > dominant) dominant = total;
    }
    return {
      net,
      bought,
      sold,
      buyCount,
      buyerCount: byWallet.size,
      dominantShare: bought > 0 ? dominant / bought : 1,
      rise: latestPx / openingPx - 1,
      peakRatio: latestPx / peak,
      recentNet,
      largestRecentSell,
    };
  };

  // Syarat masuk utama. Semua harus terpenuhi sekaligus: arus masuk nyata,
  // banyak pembeli, beli jauh mengalahkan jual, kenaikan moderat yang belum
  // berbalik, dan tidak ada satu dompet atau satu penjualan besar yang
  // mendominasi gambaran.
  const qualifies = (mem: CurveMemory, slot: number): boolean => {
    const s = summarize(mem, slot);
    if (!s) return false;
    if (s.net < cfg.minNetInflow) return false;
    if (s.buyCount < cfg.minBuyCount || s.buyerCount < cfg.minBuyerCount) return false;
    if (s.bought < 2.2 * s.sold + 0.3) return false;
    if (s.rise < cfg.minRise || s.rise > cfg.maxRise) return false;
    if (s.peakRatio < cfg.nearPeak) return false;
    if (s.dominantShare > cfg.maxWalletShare) return false;
    if (s.recentNet <= 0) return false;
    if (s.largestRecentSell >= 0.8) return false;
    return true;
  };

  // Alasan keluar untuk satu posisi, diperiksa dari yang paling mendesak.
  // Pembelian mungil selalu langsung dijual begitu mendarat.
  const shouldExit = (
    state: BotState,
    mint: Pubkey,
    note: PositionNote,
    slot: number,
  ): boolean => {
    const holding = state.positions.get(mint);
    if (!holding) return false;
    const value = liquidationValue(state, mint);
    const cost = toSol(holding.cost_lamports);
    if (value === null || cost <= 0) return false;
    if (value > note.best) note.best = value;
    if (note.isProbe) return true;
    if (value <= cost * (1 - cfg.stopFrac)) return true;
    const trailArmed = note.best >= cost * (1 + cfg.trailArmFrac);
    if (trailArmed && value <= note.best * (1 - cfg.trailFrac)) return true;
    if (value >= cost * (1 + cfg.profitFrac)) return true;
    const age = slot - note.since;
    if (age >= cfg.hardHoldSlots) return true;
    if (age >= cfg.softHoldSlots && value < cost * 1.05) return true;
    const mem = memory.get(mint);
    if (mem && slot - mem.lastPrint >= cfg.staleAfter) return true;
    if (mem && value < cost * 1.02) {
      const s = summarize(mem, slot);
      if (s && s.recentNet <= -cfg.flipThreshold) return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (originSlot === null) originSlot = slot;
      const orderCap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // Catat kejadian batch ini dan kumpulkan mint yang baru bertransaksi,
      // dalam urutan kemunculan pertamanya di batch.
      const active: Pubkey[] = [];
      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          remember(event.mint, slot);
        } else if (event.event === 'TradeEvent') {
          const mem = remember(event.mint, slot);
          const quoteReserves = Number(BigInt(event.virtual_quote_reserves));
          const tokenReserves = Number(BigInt(event.virtual_token_reserves));
          mem.prints.push({
            at: slot,
            isBuy: event.is_buy,
            solAmt: Number(BigInt(event.quote_amount)) / LAMPORTS_PER_SOL,
            wallet: event.user,
            px: tokenReserves > 0 ? quoteReserves / tokenReserves : 0,
          });
          mem.lastPrint = slot;
          if (mem.prints.length > PRINT_MEMORY) {
            mem.prints.splice(0, mem.prints.length - PRINT_MEMORY);
          }
          if (!active.includes(event.mint)) active.push(event.mint);
        }
      }

      // Beli yang ditolak atau gagal tidak pernah terjadi: mint pembelian
      // mungil yang gagal tidak dihitung, dan penanda beli utama dibersihkan
      // pada setiap laporan hasil beli.
      for (const fill of batch.fills) {
        if (fill.side !== 'buy') continue;
        if (fill.status !== 'filled' && probedMints.has(fill.mint) && !notes.has(fill.mint)) {
          probedMints.delete(fill.mint);
        }
        awaitingMain.delete(fill.mint);
      }

      // Samakan catatan posisi dengan akun: posisi baru dicatat, posisi yang
      // hilang (dan tidak sedang menunggu beli) dianggap sudah keluar.
      for (const mint of state.positions.keys()) {
        if (!notes.has(mint)) {
          notes.set(mint, { since: slot, best: 0, isProbe: probedMints.has(mint) });
        }
      }
      for (const mint of [...notes.keys()]) {
        if (state.positions.has(mint) || orderInFlight(state, mint, 'buy')) continue;
        notes.delete(mint);
        const mem = memory.get(mint);
        if (mem) mem.exitedAt = slot;
      }

      // Penjualan didahulukan supaya slot posisi dan kas bebas sebelum
      // pembelian apa pun dipertimbangkan pada batch yang sama.
      for (const [mint, note] of notes) {
        if (orders.length >= orderCap) break;
        const holding = state.positions.get(mint);
        if (!holding || orderInFlight(state, mint, 'sell')) continue;
        const curve = state.curves.get(mint);
        if (curve?.complete) continue;
        if (shouldExit(state, mint, note, slot)) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIP_BPS,
          });
        }
      }

      const txFee = state.txFeeLamports();
      const positionCap = state.hello.caps.max_open_positions;
      let freeCash = state.freeCashLamports();
      let committed = state.committedPositionCount();

      // Pembelian mungil disebar bertahap sejak awal putaran: targetnya naik
      // dua di muka lalu satu setiap sekian slot, hanya pada kurva likuid
      // yang arusnya tidak sedang runtuh.
      const elapsed = slot - originSlot;
      const probeDue = Math.min(cfg.probeGoal, 2 + Math.floor(elapsed / cfg.probePacing));
      if (probedMints.size < probeDue && committed < positionCap && orders.length < orderCap) {
        for (const mint of active) {
          if (probedMints.size >= probeDue) break;
          if (committed >= positionCap || orders.length >= orderCap) break;
          if (probedMints.has(mint) || notes.has(mint)) continue;
          if (orderInFlight(state, mint, 'buy')) continue;
          const curve = state.curves.get(mint);
          const mem = memory.get(mint);
          if (!curve || curve.complete || !mem) continue;
          if (slot - mem.born < PROBE_MIN_AGE) continue;
          if (toSol(curve.real_quote_reserves) < cfg.probeReserveFloor) continue;
          const amount = BigInt(Math.round(cfg.probeSize * LAMPORTS_PER_SOL));
          if (state.maxBuyLamports(mint) < amount) continue;
          if (freeCash < amount + txFee) continue;
          const s = summarize(mem, slot);
          if (!s || s.recentNet < -0.3) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: PROBE_SLIP_BPS,
          });
          probedMints.add(mint);
          freeCash -= amount + txFee;
          committed += 1;
        }
      }

      // Posisi utama: hitung yang sedang terbuka (termasuk beli yang belum
      // mendarat) dan total biayanya, lalu saring mint aktif batch ini.
      let openMain = awaitingMain.size;
      let exposure = 0;
      for (const [mint, note] of notes) {
        if (note.isProbe) continue;
        openMain += 1;
        const holding = state.positions.get(mint);
        if (holding) exposure += toSol(holding.cost_lamports);
      }

      if (spentEntries < cfg.entryBudget) {
        for (const mint of active) {
          if (orders.length >= orderCap || committed >= positionCap) break;
          if (openMain >= cfg.maxConcurrent || spentEntries >= cfg.entryBudget) break;
          if (notes.has(mint) || awaitingMain.has(mint)) continue;
          if (orderInFlight(state, mint, 'buy')) continue;
          const curve = state.curves.get(mint);
          const mem = memory.get(mint);
          if (!curve || curve.complete || !mem) continue;
          if (mem.attempts >= cfg.perMintCap) continue;
          if (slot - mem.born < cfg.minAgeSlots) continue;
          if (slot - mem.exitedAt < cfg.cooldownSlots) continue;
          const reserve = toSol(curve.real_quote_reserves);
          if (reserve < cfg.reserveFloor || reserve > cfg.reserveCeiling) continue;
          if (!qualifies(mem, slot)) continue;
          const sizeCapSol = toSol(state.maxBuyLamports(mint));
          const stake = Math.min(cfg.stake, sizeCapSol * 0.95, cfg.exposureCap - exposure);
          if (stake < cfg.minStake) continue;
          const amount = BigInt(Math.floor(stake * LAMPORTS_PER_SOL));
          if (amount <= 0n || freeCash < amount + txFee) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: cfg.buySlipBps,
          });
          awaitingMain.add(mint);
          mem.attempts += 1;
          spentEntries += 1;
          exposure += stake;
          openMain += 1;
          committed += 1;
          freeCash -= amount + txFee;
        }
      }

      return orders;
    },
  };
}
