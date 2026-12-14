// Titik masuk bot untuk replay paper enam jam ini.
//
// Seluruh logika keputusan tinggal di strategy.ts; berkas ini hanya
// menyambungkan strategi itu ke shim protokol di vendor/makefun-bot.ts,
// yang membaca batch dari stdin dan menulis order ke stdout. Parameter
// bawaan dipakai apa adanya karena belum ada validasi di luar sampel yang
// membenarkan perubahan angka mana pun. Uang kertas saja: harness yang
// memiliki pengisian order, fee, dan penutupan akhir putaran.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();
if (!strategy) throw new Error("strategy missing");
await runBot(strategy);
