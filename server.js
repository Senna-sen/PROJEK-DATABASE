const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const app = express();

// Baca file .env dari folder yang sama dengan server.js
try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch (err) {
  console.error('PERINGATAN: file .env tidak ditemukan di', __dirname);
}

if (!process.env.DB_PASSWORD) {
  console.error('PERINGATAN: DB_PASSWORD kosong. Cek nama file (harus ".env", bukan ".env.txt") dan isinya.');
}

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: String(process.env.DB_PASSWORD),
  database: process.env.DB_NAME,
});

// Tes koneksi saat server dinyalakan
pool.query('SELECT current_database()')
  .then(r => console.log('Terhubung ke database:', r.rows[0].current_database))
  .catch(e => console.error('Gagal terhubung ke database:', e.message));

// Membungkus query supaya error dikirim sebagai JSON
app.use(express.json());

const session = require('express-session');
const bcrypt = require('bcryptjs');
const fs = require('fs');

app.use(session({
  secret: process.env.SESSION_SECRET || 'ganti-rahasia-ini',
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, maxAge: 1000 * 60 * 60 * 8 }, // login berlaku 8 jam
}));

// ===== HAK AKSES: siapa boleh memanggil API apa =====
// Alamat yang tidak ada di tabel ini otomatis ditolak.
const SEMUA = ['Owner', 'Gudang', 'Kasir'];
const aturan = [
  // [metode, pola alamat, peran yang diizinkan]
  ['GET',    /^\/(stok|kategori|supplier|produk)$/, SEMUA],
  ['GET',    /^\/(metode|pelanggan)$/,              ['Owner', 'Kasir']],
  ['GET',    /^\/master\/\w+$/,                     ['Owner']],
  ['POST',   /^\/master\/\w+$/,                     ['Owner']],
  ['PUT',    /^\/master\/\w+\/\d+$/,                ['Owner']],
  ['DELETE', /^\/master\/\w+\/\d+$/,                ['Owner']],
  ['POST',   /^\/produk$/,                          ['Owner']],
  ['PUT',    /^\/produk\/\d+$/,                     ['Owner']],
  ['DELETE', /^\/produk\/\d+$/,                     ['Owner']],
  ['POST',   /^\/batch$/,                           ['Owner']],
  ['GET',    /^\/batch$/,                           ['Owner', 'Gudang']],
  ['PUT',    /^\/batch\/\d+$/,                      ['Owner']],
  ['DELETE', /^\/batch\/\d+$/,                      ['Owner']],
  ['GET',    /^\/pembuangan$/,                      ['Owner', 'Gudang']],
  ['POST',   /^\/pembuangan$/,                      ['Gudang']],
  ['POST',   /^\/pembuangan\/buang-kadaluarsa$/,    ['Gudang']],
  ['PUT',    /^\/pembuangan\/\d+$/,                 ['Gudang']],
  ['DELETE', /^\/pembuangan\/\d+$/,                 ['Gudang']],
  ['GET',    /^\/transaksi(\/\d+)?$/,               ['Owner', 'Kasir']],
  ['POST',   /^\/transaksi$/,                       ['Kasir']],
  ['DELETE', /^\/transaksi\/\d+$/,                  ['Owner']],
  ['PUT',    /^\/transaksi\/\d+$/,                  ['Owner']],
  ['POST',   /^\/transaksi\/\d+\/retur$/,           ['Owner']],
  ['GET',    /^\/pengguna$/,                        ['Owner']],
  ['POST',   /^\/pengguna$/,                        ['Owner']],
  ['PUT',    /^\/pengguna\/\d+$/,                   ['Owner']],
  ['DELETE', /^\/pengguna\/\d+$/,                   ['Owner']],
  ['GET',    /^\/log$/,                            ['Owner']],
  ['DELETE', /^\/log$/,                            ['Owner']],
  ['DELETE', /^\/log\/\d+$/,                       ['Owner']],
];

// ===== FASE 5: LOG AKTIVITAS =====
// Setiap permintaan yang mengubah data dan berhasil dicatat otomatis di satu tempat ini.
// Kegagalan mencatat log tidak pernah menggagalkan aksi aslinya.
const catat = (idPengguna, aksi) =>
  pool.query('INSERT INTO log_aktivitas (id_pengguna, aksi) VALUES ($1, $2)', [idPengguna, String(aksi).slice(0, 100)])
    .catch(err => console.error('Gagal mencatat log:', err.message));

const NAMA_DATA = {
  produk: 'produk', batch: 'batch stok', pembuangan: 'catatan pembuangan', transaksi: 'transaksi',
  pengguna: 'pengguna', log: 'log', kategori: 'kategori', supplier: 'supplier',
  metode: 'metode bayar', pelanggan: 'pelanggan', peran: 'peran',
};
const aksiLog = (metode, jalur, isi) => {
  const [a, b, c] = jalur.split('/').filter(Boolean);
  if (a === 'pembuangan' && b === 'buang-kadaluarsa') return `Buang semua stok kadaluarsa (${isi?.batch ?? 0} batch, ${isi?.unit ?? 0} unit)`;
  if (a === 'transaksi' && c === 'retur') return `Retur transaksi #${b} (nilai ${isi?.nilai ?? 0})`;
  if (a === 'transaksi' && metode === 'POST') return `Buat transaksi #${isi?.id ?? ''}`;
  if (a === 'log' && !b) return `Hapus ${isi?.dihapus ?? 0} log lama`;
  const jenis = a === 'master' ? b : a;
  const id = (a === 'master' ? c : b) ?? isi?.id;
  const kata = { POST: 'Tambah', PUT: 'Ubah', DELETE: 'Hapus' }[metode] || metode;
  return `${kata} ${NAMA_DATA[jenis] || jenis}${id ? ' #' + id : ''}`;
};

app.use('/api', (req, res, next) => {
  if (['/login', '/logout', '/saya'].includes(req.path)) return next();
  const user = req.session.user;
  if (!user) return res.status(401).json({ error: 'Silakan login dulu.' });
  const cocok = aturan.find(([metode, pola]) => metode === req.method && pola.test(req.path));
  if (!cocok || !cocok[2].includes(user.peran)) {
    return res.status(403).json({ error: `Akses ditolak untuk peran ${user.peran}.` });
  }
  if (req.method !== 'GET') {
    const kirim = res.json.bind(res);
    const jalur = req.path; // diambil sekarang, karena setelah respons selesai Express sudah mengembalikan alamat penuhnya
    let isi;
    res.json = (b) => { isi = b; return kirim(b); };
    res.on('finish', () => { if (res.statusCode < 400) catat(user.id, aksiLog(req.method, jalur, isi)); });
  }
  next();
});

const httpErr = (status, msg) => Object.assign(new Error(msg), { status });

const pesan = (err) =>
  err.status ? err.message
  : err.code === '23503' ? 'Data ini masih dipakai di tabel lain (stok atau transaksi), jadi tidak bisa dihapus.'
  : err.code === '23505' ? 'Data yang sama sudah ada (nilai unik seperti barcode atau nama tidak boleh kembar).'
  : err.code === '23502' ? 'Ada kolom wajib yang masih kosong.'
  : err.message;

const api = (handler) => async (req, res) => {
  try {
    res.json(await handler(req));
  } catch (err) {
    res.status(err.status || 500).json({ error: pesan(err) });
  }
};

// ===== LOGIN dan HALAMAN PER PERAN =====
const tujuan = { Owner: '/owner', Gudang: '/gudang', Kasir: '/kasir' };

// Pakai owner.html / gudang.html / kasir.html kalau sudah ada.
// Sementara belum dibuat, dipakai index.html sebagai pengganti.
const halaman = (nama) => {
  const f = path.join(__dirname, nama + '.html');
  return fs.existsSync(f) ? f : path.join(__dirname, 'index.html');
};

app.get('/', (req, res) => {
  res.redirect(req.session.user ? tujuan[req.session.user.peran] : '/login');
});

app.get('/login', (req, res) => {
  if (req.session.user) return res.redirect(tujuan[req.session.user.peran]);
  res.sendFile(path.join(__dirname, 'login.html'));
});

// Tiap peran hanya boleh membuka halamannya sendiri
for (const [peran, url] of Object.entries(tujuan)) {
  app.get(url, (req, res) => {
    const u = req.session.user;
    if (!u) return res.redirect('/login');
    if (u.peran !== peran) return res.redirect(tujuan[u.peran]);
    res.sendFile(halaman(peran.toLowerCase()));
  });
}

app.post('/api/login', api(async (req) => {
  const { username, password } = req.body;
  const r = await pool.query(
    `SELECT u.id, u.username, u.nama_lengkap, u.password_hash, p.nama_peran
     FROM pengguna u JOIN peran p ON p.id = u.id_peran
     WHERE u.username = $1`, [username || '']);
  const u = r.rows[0];
  const cocok = u && await bcrypt.compare(password || '', u.password_hash);
  if (!cocok) throw httpErr(401, 'Username atau password salah.');
  req.session.user = { id: u.id, username: u.username, nama: u.nama_lengkap, peran: u.nama_peran };
  catat(u.id, 'Login');
  return { peran: u.nama_peran, tujuan: tujuan[u.nama_peran] };
}));

app.post('/api/logout', (req, res) => {
  if (req.session.user) catat(req.session.user.id, 'Logout');
  req.session.destroy(() => res.json({ ok: true }));
});

// Siapa yang sedang login (dipakai halaman untuk menampilkan nama)
app.get('/api/saya', (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Belum login.' });
  res.json(req.session.user);
});

// Data stok per produk (dari view v_stok)
app.get('/api/stok', api(async () => {
  const r = await pool.query('SELECT * FROM v_stok ORDER BY id');
  return r.rows;
}));

// Daftar transaksi
app.get('/api/transaksi', api(async (req) => {
  const u = req.session.user;
  const r = await pool.query(`
    SELECT t.id, t.tanggal, t.total, t.bayar, t.id_pengguna, t.id_metode, t.id_pelanggan,
           u.nama_lengkap AS nama_kasir,
           (SELECT COUNT(*) FROM detail_transaksi d WHERE d.id_transaksi = t.id) AS jumlah_item
    FROM transaksi t
    LEFT JOIN pengguna u ON u.id = t.id_pengguna
    WHERE ($1::int IS NULL OR t.id_pengguna = $1)
    ORDER BY t.id DESC`, [u.peran === 'Kasir' ? u.id : null]);
  return r.rows;
}));

// Detail satu transaksi (isi struk)
app.get('/api/transaksi/:id', api(async (req) => {
  const head = await pool.query(`
    SELECT t.*, m.nama_metode, pl.nama AS nama_pelanggan, u.nama_lengkap AS nama_kasir
    FROM transaksi t
    LEFT JOIN metode_pembayaran m ON m.id = t.id_metode
    LEFT JOIN pelanggan pl ON pl.id = t.id_pelanggan
    LEFT JOIN pengguna u ON u.id = t.id_pengguna
    WHERE t.id = $1`, [req.params.id]);
  const me = req.session.user;
  if (head.rows[0] && me.peran === 'Kasir' && head.rows[0].id_pengguna !== me.id) {
    throw httpErr(403, 'Struk ini bukan milik Anda.');
  }
  const items = await pool.query(`
    SELECT d.id AS id_detail, p.nama, d.jumlah, d.harga_satuan, d.jumlah * d.harga_satuan AS subtotal
    FROM detail_transaksi d
    JOIN batch_stok b ON b.id = d.id_batch
    JOIN produk p ON p.id = b.id_produk
    WHERE d.id_transaksi = $1
    ORDER BY d.id`, [req.params.id]);
  return { transaksi: head.rows[0], items: items.rows };
}));

// ================= CRUD =================

// Data pendukung untuk dropdown
app.get('/api/kategori', api(async () => (await pool.query('SELECT * FROM kategori ORDER BY id')).rows));
app.get('/api/supplier', api(async () => (await pool.query('SELECT * FROM supplier ORDER BY id')).rows));

// READ: semua produk (data mentah untuk form edit)
app.get('/api/produk', api(async () => (await pool.query('SELECT * FROM produk ORDER BY id')).rows));

// Validasi dan susun data produk
const dataProduk = (b) => {
  if (!b.nama || !b.kode_barcode) throw httpErr(400, 'Barcode dan nama wajib diisi.');
  if (!(Number(b.harga_jual) > 0) || !(Number(b.harga_beli) >= 0)) throw httpErr(400, 'Harga beli dan harga jual harus berupa angka.');
  return [b.kode_barcode, b.nama, b.id_kategori || null, b.satuan || 'pcs',
          Number(b.harga_beli), Number(b.harga_jual), Number(b.stok_minimum) || 0];
};

// CREATE produk
app.post('/api/produk', api(async (req) => {
  const r = await pool.query(
    `INSERT INTO produk (kode_barcode, nama, id_kategori, satuan, harga_beli, harga_jual, stok_minimum)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, dataProduk(req.body));
  return r.rows[0];
}));

// UPDATE produk
app.put('/api/produk/:id', api(async (req) => {
  const r = await pool.query(
    `UPDATE produk SET kode_barcode=$1, nama=$2, id_kategori=$3, satuan=$4,
            harga_beli=$5, harga_jual=$6, stok_minimum=$7 WHERE id=$8 RETURNING *`,
    [...dataProduk(req.body), req.params.id]);
  if (!r.rows[0]) throw httpErr(404, 'Produk tidak ditemukan.');
  return r.rows[0];
}));

// DELETE produk (gagal jika sudah punya riwayat stok/transaksi)
app.delete('/api/produk/:id', api(async (req) => {
  await pool.query('DELETE FROM produk WHERE id = $1', [req.params.id]);
  return { ok: true };
}));

// CREATE barang masuk (batch stok baru)
app.post('/api/batch', api(async (req) => {
  const b = req.body;
  if (!b.id_produk || !(Number(b.jumlah_masuk) > 0) || !b.tanggal_kadaluarsa) {
    throw httpErr(400, 'Produk, jumlah, dan tanggal kadaluarsa wajib diisi.');
  }
  const r = await pool.query(
    `INSERT INTO batch_stok (id_produk, id_supplier, jumlah_masuk, tanggal_masuk, tanggal_kadaluarsa)
     VALUES ($1,$2,$3,COALESCE($4::date, CURRENT_DATE),$5) RETURNING *`,
    [b.id_produk, b.id_supplier || null, b.jumlah_masuk, b.tanggal_masuk || null, b.tanggal_kadaluarsa]);
  return r.rows[0];
}));

// CREATE transaksi (kasir). Stok diambil dari batch yang paling dekat kadaluarsa,
// batch yang sudah kadaluarsa dilewati. Semua langkah dalam satu transaksi database.
app.post('/api/transaksi', api(async (req) => {
  const { items, bayar, id_metode, id_pelanggan } = req.body;
  if (!id_metode) throw httpErr(400, 'Pilih metode pembayaran.');
  if (!Array.isArray(items) || !items.length) throw httpErr(400, 'Keranjang masih kosong.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const id = (await client.query(
      'INSERT INTO transaksi (total, bayar, id_pengguna, id_metode, id_pelanggan) VALUES (0, 0, $1, $2, $3) RETURNING id',
      [req.session.user.id, id_metode, id_pelanggan || null])).rows[0].id;
    let total = 0;

    for (const it of items) {
      let perlu = parseInt(it.jumlah, 10);
      if (!(perlu > 0)) throw httpErr(400, 'Jumlah harus lebih dari 0.');

      // Kunci baris produk agar dua kasir tidak mengambil stok yang sama
      const p = (await client.query('SELECT nama, harga_jual FROM produk WHERE id = $1 FOR UPDATE', [it.id_produk])).rows[0];
      if (!p) throw httpErr(404, 'Produk tidak ditemukan.');

      const batches = (await client.query(
        `SELECT id_batch, sisa FROM v_batch
         WHERE id_produk = $1 AND sisa > 0 AND tanggal_kadaluarsa >= CURRENT_DATE
         ORDER BY tanggal_kadaluarsa, id_batch`, [it.id_produk])).rows;

      for (const b of batches) {
        if (perlu <= 0) break;
        const ambil = Math.min(perlu, Number(b.sisa));
        await client.query(
          'INSERT INTO detail_transaksi (id_transaksi, id_batch, jumlah, harga_satuan) VALUES ($1,$2,$3,$4)',
          [id, b.id_batch, ambil, p.harga_jual]);
        total += ambil * Number(p.harga_jual);
        perlu -= ambil;
      }
      if (perlu > 0) throw httpErr(400, `Stok ${p.nama} tidak cukup (kurang ${perlu}).`);
    }

    if (!(Number(bayar) >= total)) throw httpErr(400, 'Uang bayar kurang dari total.');
    await client.query('UPDATE transaksi SET total = $1, bayar = $2 WHERE id = $3', [total, bayar, id]);
    await client.query('COMMIT');
    return { id, total };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// DELETE transaksi (detail ikut terhapus, stok otomatis kembali)
app.delete('/api/transaksi/:id', api(async (req) => {
  await pool.query('DELETE FROM transaksi WHERE id = $1', [req.params.id]);
  return { ok: true };
}));

app.get('/api/metode', api(async () => (await pool.query('SELECT * FROM metode_pembayaran ORDER BY id')).rows));
app.get('/api/pelanggan', api(async () => (await pool.query('SELECT * FROM pelanggan ORDER BY nama')).rows));

// ===== BATCH STOK: daftar, ubah, hapus (tambah sudah ada di atas) =====
// Tanggal dikirim sebagai teks YYYY-MM-DD supaya tidak bergeser karena zona waktu.
app.get('/api/batch', api(async () => (await pool.query(`
  SELECT b.id, b.id_produk, b.id_supplier, b.jumlah_masuk,
         to_char(b.tanggal_masuk, 'YYYY-MM-DD') AS tanggal_masuk,
         to_char(b.tanggal_kadaluarsa, 'YYYY-MM-DD') AS tanggal_kadaluarsa,
         v.terjual, v.sisa
  FROM batch_stok b JOIN v_batch v ON v.id_batch = b.id
  ORDER BY b.id DESC`)).rows));

app.put('/api/batch/:id', api(async (req) => {
  const b = req.body;
  const jumlah = Number(b.jumlah_masuk);
  if (!(jumlah > 0) || !b.tanggal_kadaluarsa) throw httpErr(400, 'Jumlah dan tanggal kadaluarsa wajib diisi.');

  const cek = (await pool.query(
    'SELECT b.jumlah_masuk, v.sisa FROM batch_stok b JOIN v_batch v ON v.id_batch = b.id WHERE b.id = $1',
    [req.params.id])).rows[0];
  if (!cek) throw httpErr(404, 'Batch tidak ditemukan.');

  // Jumlah masuk tidak boleh lebih kecil dari yang sudah terjual atau dibuang
  const terpakai = Number(cek.jumlah_masuk) - Number(cek.sisa);
  if (jumlah < terpakai) throw httpErr(400, `Jumlah masuk tidak boleh kurang dari ${terpakai} (sudah terjual atau dibuang).`);

  const r = await pool.query(
    `UPDATE batch_stok SET id_supplier = $1, jumlah_masuk = $2,
            tanggal_masuk = COALESCE($3::date, tanggal_masuk), tanggal_kadaluarsa = $4
     WHERE id = $5 RETURNING id`,
    [b.id_supplier || null, jumlah, b.tanggal_masuk || null, b.tanggal_kadaluarsa, req.params.id]);
  return r.rows[0];
}));

// Batch yang sudah punya penjualan atau pembuangan ditolak oleh foreign key
app.delete('/api/batch/:id', api(async (req) => {
  await pool.query('DELETE FROM batch_stok WHERE id = $1', [req.params.id]);
  return { ok: true };
}));

// ===== PEMBUANGAN BARANG (Gudang) =====
// Stok sisa otomatis berkurang karena view v_batch ikut menghitung tabel ini.
const ALASAN = ['Kadaluarsa', 'Rusak', 'Retur supplier'];

const cekPembuangan = (b) => {
  if (!(Number(b.jumlah) > 0)) throw httpErr(400, 'Jumlah harus lebih dari 0.');
  if (!ALASAN.includes(b.alasan)) throw httpErr(400, 'Pilih alasan pembuangan.');
};

app.get('/api/pembuangan', api(async () => (await pool.query(`
  SELECT d.id, d.id_batch, d.jumlah, d.alasan, to_char(d.tanggal, 'YYYY-MM-DD') AS tanggal,
         p.nama AS produk, u.nama_lengkap AS pencatat, d.jumlah * p.harga_beli AS nilai
  FROM pembuangan_barang d
  JOIN batch_stok b ON b.id = d.id_batch
  JOIN produk p ON p.id = b.id_produk
  LEFT JOIN pengguna u ON u.id = d.id_pengguna
  ORDER BY d.id DESC`)).rows));

app.post('/api/pembuangan', api(async (req) => {
  const b = req.body;
  cekPembuangan(b);
  const batch = (await pool.query('SELECT sisa FROM v_batch WHERE id_batch = $1', [b.id_batch])).rows[0];
  if (!batch) throw httpErr(404, 'Batch tidak ditemukan.');
  if (Number(b.jumlah) > Number(batch.sisa)) throw httpErr(400, `Jumlah melebihi sisa batch (${batch.sisa}).`);
  const r = await pool.query(
    `INSERT INTO pembuangan_barang (id_batch, jumlah, alasan, tanggal, id_pengguna)
     VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5) RETURNING id`,
    [b.id_batch, b.jumlah, b.alasan, b.tanggal || null, req.session.user.id]);
  return r.rows[0];
}));

app.put('/api/pembuangan/:id', api(async (req) => {
  const b = req.body;
  cekPembuangan(b);
  const cek = (await pool.query(
    `SELECT d.jumlah AS lama, v.sisa
     FROM pembuangan_barang d JOIN v_batch v ON v.id_batch = d.id_batch WHERE d.id = $1`,
    [req.params.id])).rows[0];
  if (!cek) throw httpErr(404, 'Catatan tidak ditemukan.');
  const boleh = Number(cek.sisa) + Number(cek.lama);
  if (Number(b.jumlah) > boleh) throw httpErr(400, `Jumlah melebihi sisa batch (${boleh}).`);
  const r = await pool.query(
    `UPDATE pembuangan_barang SET jumlah = $1, alasan = $2, tanggal = COALESCE($3::date, tanggal)
     WHERE id = $4 RETURNING id`,
    [b.jumlah, b.alasan, b.tanggal || null, req.params.id]);
  return r.rows[0];
}));

app.delete('/api/pembuangan/:id', api(async (req) => {
  await pool.query('DELETE FROM pembuangan_barang WHERE id = $1', [req.params.id]);
  return { ok: true };
}));

// Fitur tambahan: satu klik membuang semua stok kadaluarsa yang masih tersisa
app.post('/api/pembuangan/buang-kadaluarsa', api(async (req) => {
  const r = await pool.query(
    `WITH baru AS (
       INSERT INTO pembuangan_barang (id_batch, jumlah, alasan, id_pengguna)
       SELECT v.id_batch, v.sisa, 'Kadaluarsa', $1
       FROM v_batch v WHERE v.tanggal_kadaluarsa < CURRENT_DATE AND v.sisa > 0
       RETURNING id_batch, jumlah
     )
     SELECT COUNT(*) AS batch, COALESCE(SUM(baru.jumlah), 0) AS unit,
            COALESCE(SUM(baru.jumlah * p.harga_beli), 0) AS nilai
     FROM baru
     JOIN batch_stok b ON b.id = baru.id_batch
     JOIN produk p ON p.id = b.id_produk`, [req.session.user.id]);
  return r.rows[0];
}));

// ===== CRUD MASTER DATA (Owner) =====
// Satu kode untuk 5 tabel sederhana. Nama tabel dan kolom hanya dari daftar ini,
// jadi aman dari penyisipan SQL lewat alamat.
const master = {
  kategori:  { tabel: 'kategori',          kolom: ['nama_kategori'] },
  supplier:  { tabel: 'supplier',          kolom: ['nama', 'kontak', 'alamat'] },
  metode:    { tabel: 'metode_pembayaran', kolom: ['nama_metode'] },
  pelanggan: { tabel: 'pelanggan',         kolom: ['nama', 'no_hp'] },
  peran:     { tabel: 'peran',             kolom: ['nama_peran'] },
};
const PERAN_BAWAAN = ['Owner', 'Gudang', 'Kasir'];

const ambilConfig = (req) => {
  const c = master[req.params.nama];
  if (!c) throw httpErr(404, 'Tabel tidak dikenal.');
  return c;
};
const nilaiForm = (c, body) => {
  const v = c.kolom.map(k => String(body[k] ?? '').trim() || null);
  if (!v[0]) throw httpErr(400, `Kolom ${c.kolom[0]} wajib diisi.`);
  return v;
};
// Peran bawaan dikunci supaya Owner tidak mengunci dirinya sendiri
const jagaPeranBawaan = async (req) => {
  if (req.params.nama !== 'peran') return;
  const r = await pool.query('SELECT nama_peran FROM peran WHERE id = $1', [req.params.id]);
  if (r.rows[0] && PERAN_BAWAAN.includes(r.rows[0].nama_peran)) {
    throw httpErr(400, 'Peran bawaan sistem (Owner, Gudang, Kasir) tidak boleh diubah atau dihapus.');
  }
};

app.get('/api/master/:nama', api(async (req) => {
  const c = ambilConfig(req);
  return (await pool.query(`SELECT * FROM ${c.tabel} ORDER BY id`)).rows;
}));

app.post('/api/master/:nama', api(async (req) => {
  const c = ambilConfig(req);
  const tanda = c.kolom.map((_, i) => `$${i + 1}`).join(', ');
  const r = await pool.query(
    `INSERT INTO ${c.tabel} (${c.kolom.join(', ')}) VALUES (${tanda}) RETURNING *`, nilaiForm(c, req.body));
  return r.rows[0];
}));

app.put('/api/master/:nama/:id', api(async (req) => {
  const c = ambilConfig(req);
  await jagaPeranBawaan(req);
  const set = c.kolom.map((k, i) => `${k} = $${i + 1}`).join(', ');
  const r = await pool.query(
    `UPDATE ${c.tabel} SET ${set} WHERE id = $${c.kolom.length + 1} RETURNING *`,
    [...nilaiForm(c, req.body), req.params.id]);
  if (!r.rows[0]) throw httpErr(404, 'Data tidak ditemukan.');
  return r.rows[0];
}));

app.delete('/api/master/:nama/:id', api(async (req) => {
  const c = ambilConfig(req);
  await jagaPeranBawaan(req);
  await pool.query(`DELETE FROM ${c.tabel} WHERE id = $1`, [req.params.id]);
  return { ok: true };
}));

// ===== FASE 4: UBAH TRANSAKSI dan RETUR (Owner) =====
// Ubah data pembayaran. Item dan total tidak diubah di sini, itu urusan retur.
app.put('/api/transaksi/:id', api(async (req) => {
  const { id_metode, id_pelanggan, bayar } = req.body;
  if (!id_metode) throw httpErr(400, 'Pilih metode pembayaran.');
  const t = (await pool.query('SELECT total FROM transaksi WHERE id = $1', [req.params.id])).rows[0];
  if (!t) throw httpErr(404, 'Transaksi tidak ditemukan.');
  const m = (await pool.query('SELECT nama_metode FROM metode_pembayaran WHERE id = $1', [id_metode])).rows[0];
  if (!m) throw httpErr(400, 'Metode pembayaran tidak ditemukan.');

  // Non-tunai selalu dibayar pas, sama seperti di halaman kasir
  const uang = m.nama_metode === 'Tunai' ? Number(bayar) : Number(t.total);
  if (!(uang >= Number(t.total))) throw httpErr(400, 'Uang bayar kurang dari total.');

  const r = await pool.query(
    `UPDATE transaksi SET id_metode = $1, id_pelanggan = $2, bayar = $3
     WHERE id = $4 AND total <= $3 RETURNING id`,
    [id_metode, id_pelanggan || null, uang, req.params.id]);
  if (!r.rows[0]) throw httpErr(400, 'Uang bayar kurang dari total.');
  return r.rows[0];
}));

// Retur: sebagian atau seluruh jumlah satu baris barang dikembalikan pelanggan.
// Stok kembali otomatis (sisa batch dihitung dari data), total dan uang bayar
// berkurang sebesar nilai retur, sehingga kembalian transaksi tetap sama.
app.post('/api/transaksi/:id/retur', api(async (req) => {
  const idDetail = parseInt(req.body.id_detail, 10);
  const jumlah = parseInt(req.body.jumlah, 10);
  if (!(idDetail > 0)) throw httpErr(400, 'Pilih barang yang diretur.');
  if (!(jumlah > 0)) throw httpErr(400, 'Jumlah retur harus lebih dari 0.');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const t = (await client.query('SELECT id FROM transaksi WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!t) throw httpErr(404, 'Transaksi tidak ditemukan.');
    const d = (await client.query(
      'SELECT jumlah, harga_satuan FROM detail_transaksi WHERE id = $1 AND id_transaksi = $2',
      [idDetail, req.params.id])).rows[0];
    if (!d) throw httpErr(404, 'Barang itu tidak ada di transaksi ini.');
    if (jumlah > d.jumlah) throw httpErr(400, `Jumlah retur melebihi jumlah yang dibeli (${d.jumlah}).`);

    if (jumlah === d.jumlah) await client.query('DELETE FROM detail_transaksi WHERE id = $1', [idDetail]);
    else await client.query('UPDATE detail_transaksi SET jumlah = jumlah - $1 WHERE id = $2', [jumlah, idDetail]);

    const nilai = jumlah * Number(d.harga_satuan);
    await client.query('UPDATE transaksi SET total = total - $1::numeric, bayar = bayar - $1::numeric WHERE id = $2', [nilai, req.params.id]);
    await client.query('COMMIT');
    return { ok: true, nilai };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}));

// ===== FASE 4: KELOLA AKUN (Owner) =====
// Hash password tidak pernah dikirim ke browser.
const cekPengguna = (b, baru) => {
  const nama = String(b.nama_lengkap ?? '').trim();
  if (!nama) throw httpErr(400, 'Nama lengkap wajib diisi.');
  if (!(Number(b.id_peran) > 0)) throw httpErr(400, 'Pilih peran.');
  const sandi = String(b.password ?? '');
  if ((baru || sandi) && sandi.length < 6) throw httpErr(400, 'Password minimal 6 karakter.');
  return { nama, id_peran: Number(b.id_peran), sandi };
};
const cariPeran = async (id) => (await pool.query('SELECT nama_peran FROM peran WHERE id = $1', [id])).rows[0];

app.get('/api/pengguna', api(async () =>
  (await pool.query('SELECT id, username, nama_lengkap, id_peran FROM pengguna ORDER BY id')).rows));

app.post('/api/pengguna', api(async (req) => {
  const username = String(req.body.username ?? '').trim();
  if (!/^[A-Za-z0-9_.-]{3,30}$/.test(username)) {
    throw httpErr(400, 'Username 3-30 karakter: huruf, angka, titik, garis bawah, atau strip.');
  }
  const d = cekPengguna(req.body, true);
  if (!(await cariPeran(d.id_peran))) throw httpErr(400, 'Peran tidak ditemukan.');
  const hash = await bcrypt.hash(d.sandi, 10);
  try {
    const r = await pool.query(
      `INSERT INTO pengguna (username, password_hash, nama_lengkap, id_peran)
       VALUES ($1, $2, $3, $4) RETURNING id, username, nama_lengkap, id_peran`,
      [username, hash, d.nama, d.id_peran]);
    return r.rows[0];
  } catch (err) {
    if (err.code === '23505') throw httpErr(400, `Username "${username}" sudah dipakai.`);
    throw err;
  }
}));

app.put('/api/pengguna/:id', api(async (req) => {
  const d = cekPengguna(req.body, false);
  const lama = (await pool.query(
    'SELECT p.nama_peran FROM pengguna u JOIN peran p ON p.id = u.id_peran WHERE u.id = $1',
    [req.params.id])).rows[0];
  if (!lama) throw httpErr(404, 'Pengguna tidak ditemukan.');
  const baru = await cariPeran(d.id_peran);
  if (!baru) throw httpErr(400, 'Peran tidak ditemukan.');

  const saya = Number(req.params.id) === req.session.user.id;
  // Owner tidak boleh menurunkan perannya sendiri, supaya sistem selalu punya Owner
  if (saya && baru.nama_peran !== lama.nama_peran) {
    throw httpErr(400, 'Anda tidak bisa mengubah peran akun Anda sendiri.');
  }
  const hash = d.sandi ? await bcrypt.hash(d.sandi, 10) : null;
  const r = await pool.query(
    `UPDATE pengguna SET nama_lengkap = $1, id_peran = $2, password_hash = COALESCE($3, password_hash)
     WHERE id = $4 RETURNING id`,
    [d.nama, d.id_peran, hash, req.params.id]);
  if (saya) req.session.user.nama = d.nama;
  return r.rows[0];
}));

app.delete('/api/pengguna/:id', api(async (req) => {
  if (Number(req.params.id) === req.session.user.id) {
    throw httpErr(400, 'Anda tidak bisa menghapus akun yang sedang dipakai.');
  }
  try {
    const r = await pool.query('DELETE FROM pengguna WHERE id = $1 RETURNING id', [req.params.id]);
    if (!r.rows[0]) throw httpErr(404, 'Pengguna tidak ditemukan.');
  } catch (err) {
    if (err.code === '23503') {
      throw httpErr(400, 'Akun ini sudah punya transaksi, catatan pembuangan, atau log aktivitas, jadi tidak bisa dihapus agar riwayatnya tetap utuh. Ubah perannya atau ganti passwordnya saja.');
    }
    throw err;
  }
  return { ok: true };
}));

// ===== FASE 5: TAMPILKAN DAN BERSIHKAN LOG (Owner) =====
// Log dibuat otomatis oleh sistem dan sengaja tidak bisa diubah, supaya riwayat tetap dapat dipercaya.
app.get('/api/log', api(async () => (await pool.query(`
  SELECT l.id, l.id_pengguna, l.aksi, l.waktu,
         u.nama_lengkap AS pengguna, p.nama_peran AS peran
  FROM log_aktivitas l
  LEFT JOIN pengguna u ON u.id = l.id_pengguna
  LEFT JOIN peran p ON p.id = u.id_peran
  ORDER BY l.waktu DESC, l.id DESC
  LIMIT 500`)).rows));

app.delete('/api/log/:id', api(async (req) => {
  const r = await pool.query('DELETE FROM log_aktivitas WHERE id = $1 RETURNING id', [req.params.id]);
  if (!r.rows[0]) throw httpErr(404, 'Log tidak ditemukan.');
  return { ok: true };
}));

// Hapus log yang lebih lama dari sekian hari
app.delete('/api/log', api(async (req) => {
  const hari = parseInt(req.body.hari, 10);
  if (!(hari >= 1)) throw httpErr(400, 'Isi jumlah hari minimal 1.');
  const r = await pool.query("DELETE FROM log_aktivitas WHERE waktu < now() - make_interval(days => $1)", [hari]);
  return { ok: true, dihapus: r.rowCount };
}));

// Halaman lama (produk, barang masuk, transaksi), sementara sampai Fase 2 selesai
app.get('/owner/lama', (req, res) => {
  const u = req.session.user;
  if (!u) return res.redirect('/login');
  if (u.peran !== 'Owner') return res.redirect(tujuan[u.peran]);
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(3000, () => {
  console.log('Server jalan di http://localhost:3000');
});
