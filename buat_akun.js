// Membuat 3 akun awal (owner, gudang, kasir) dengan password ter-hash.
// Aman dijalankan ulang: akun yang sudah ada dilewati.
// Cara pakai: node buat_akun.js

const path = require('path');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');

process.loadEnvFile(path.join(__dirname, '.env'));

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: String(process.env.DB_PASSWORD),
  database: process.env.DB_NAME,
});

// Password ini hanya untuk demo. Ganti sebelum dipakai sungguhan.
const akun = [
  { username: 'owner',  password: 'owner123',  nama: 'Pemilik Toko', peran: 'Owner' },
  { username: 'gudang', password: 'gudang123', nama: 'Staf Gudang',  peran: 'Gudang' },
  { username: 'kasir',  password: 'kasir123',  nama: 'Kasir Toko',   peran: 'Kasir' },
];

(async () => {
  try {
    for (const a of akun) {
      const peran = await pool.query('SELECT id FROM peran WHERE nama_peran = $1', [a.peran]);
      if (!peran.rows[0]) {
        throw new Error(`Peran "${a.peran}" belum ada di tabel peran. Jalankan dulu UPDATE peran di pgAdmin.`);
      }
      const hash = await bcrypt.hash(a.password, 10);
      const r = await pool.query(
        `INSERT INTO pengguna (username, password_hash, nama_lengkap, id_peran)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (username) DO NOTHING`,
        [a.username, hash, a.nama, peran.rows[0].id]);
      console.log(`${a.username.padEnd(8)} ${r.rowCount ? 'dibuat' : 'sudah ada (dilewati)'}`);
    }
  } catch (err) {
    console.error('Gagal:', err.message);
  } finally {
    await pool.end();
  }
})();
