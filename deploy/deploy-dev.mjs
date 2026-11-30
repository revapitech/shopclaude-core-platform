import { Client } from 'ssh2';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const HOST = '69.62.73.165';
const USER = 'root';
const PASS = 'Revapitech@123';

function ssh(conn, cmd) {
  return new Promise((resolve, reject) => {
    conn.exec(cmd, (err, stream) => {
      if (err) return reject(err);
      let out = '', errOut = '';
      stream.on('data', d => { out += d; process.stdout.write(d); });
      stream.stderr.on('data', d => { errOut += d; process.stderr.write(d); });
      stream.on('close', (code) => {
        if (code !== 0) return reject(new Error(`Command failed (exit ${code}): ${cmd}\n${errOut}`));
        resolve(out);
      });
    });
  });
}

function scpFile(conn, localPath, remotePath) {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) return reject(err);
      const stat = fs.statSync(localPath);
      console.log(`  Uploading ${path.basename(localPath)} (${(stat.size/1024/1024).toFixed(1)} MB)...`);
      sftp.fastPut(localPath, remotePath, {}, (err) => {
        if (err) return reject(err);
        console.log(`  ✓ ${path.basename(localPath)} uploaded`);
        resolve();
      });
    });
  });
}

function scpDir(conn, localDir, remoteDir) {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) return reject(err);

      const uploadDir = (lDir, rDir, cb) => {
        sftp.mkdir(rDir, () => { // ignore error if exists
          const entries = fs.readdirSync(lDir);
          let pending = entries.length;
          if (!pending) return cb();
          entries.forEach(entry => {
            const lPath = path.join(lDir, entry);
            const rPath = rDir + '/' + entry;
            if (fs.statSync(lPath).isDirectory()) {
              uploadDir(lPath, rPath, () => { if (--pending === 0) cb(); });
            } else {
              sftp.fastPut(lPath, rPath, {}, (err) => {
                if (err) console.error(`  Warning: failed to upload ${entry}: ${err.message}`);
                if (--pending === 0) cb();
              });
            }
          });
        });
      };

      uploadDir(localDir, remoteDir, () => {
        console.log(`  ✓ ${path.basename(localDir)}/ uploaded`);
        resolve();
      });
    });
  });
}

async function deploy() {
  const conn = new Client();

  await new Promise((resolve, reject) => {
    conn.on('ready', resolve).on('error', reject).connect({
      host: HOST, port: 22, username: USER, password: PASS,
      readyTimeout: 20000,
    });
  });

  console.log('Connected to VPS.\n');

  try {
    console.log('[1/4] Uploading backend JAR...');
    await scpFile(conn,
      path.join(ROOT, 'backend/target/gosuas-core-backend-0.0.1-SNAPSHOT.jar'),
      '/tmp/shopclaude-dev.jar'
    );

    console.log('\n[2/4] Uploading frontend dist...');
    await ssh(conn, 'rm -rf /tmp/shopclaude-dev-frontend && mkdir -p /tmp/shopclaude-dev-frontend');
    await scpDir(conn, path.join(ROOT, 'frontend/dist'), '/tmp/shopclaude-dev-frontend');

    console.log('\n[3/4] Uploading service file and deploy script...');
    await scpFile(conn, path.join(ROOT, 'deploy/shopclaude-dev.service'), '/tmp/shopclaude-dev.service');
    await scpFile(conn, path.join(ROOT, 'deploy/vps-deploy-shopclaude-dev.sh'), '/tmp/vps-deploy-shopclaude-dev.sh');

    console.log('\n[4/4] Running deploy script on server...\n');
    await ssh(conn, 'bash /tmp/vps-deploy-shopclaude-dev.sh');

    console.log('\n✅ Deployment complete!');
    console.log('   https://dev.theshopclaude.com');
    console.log('   https://sabaristore.dev.theshopclaude.com');
  } finally {
    conn.end();
  }
}

deploy().catch(err => {
  console.error('\n❌ Deployment failed:', err.message);
  process.exit(1);
});