'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const projectRoot = path.resolve(__dirname, '..');
const packageDirectory = path.join(projectRoot, 'Установка VPS');
const outputPath = path.join(packageDirectory, 'personal-notes-vps.zip');
const appFiles = [
  'server.js',
  'package.json',
  'package-lock.json',
  'README.md',
  '.env.example',
  'scripts/create-superadmin.js',
  ...walkFiles(path.join(projectRoot, 'public')).map((file) => path.relative(projectRoot, file).split(path.sep).join('/'))
].sort();

const entries = [
  { name: 'install-vps.sh', data: fs.readFileSync(path.join(__dirname, 'install-vps.template.sh')) },
  { name: 'README.txt', data: fs.readFileSync(path.join(__dirname, 'README-vps.txt')) },
  ...appFiles.map((file) => ({
    name: `site/${file}`,
    data: fs.readFileSync(path.join(projectRoot, file))
  }))
];

fs.mkdirSync(packageDirectory, { recursive: true });
fs.writeFileSync(outputPath, makeZip(entries));
console.log(`Created ${path.relative(projectRoot, outputPath)} (${fs.statSync(outputPath).size.toLocaleString()} bytes; ${entries.length} files).`);

function walkFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(fullPath));
    else if (entry.isFile()) files.push(fullPath);
  }
  return files;
}

function makeZip(files) {
  if (files.length > 0xffff) throw new Error('Too many files for a ZIP archive.');
  const localRecords = [];
  const centralRecords = [];
  const { dosTime, dosDate } = getDosTimestamp(new Date());
  let localOffset = 0;

  for (const file of files) {
    const name = Buffer.from(file.name.replaceAll('\\', '/'), 'utf8');
    if (name.length > 0xffff || file.data.length > 0xffffffff) throw new Error(`ZIP entry is too large: ${file.name}`);
    const compressed = zlib.deflateRawSync(file.data, { level: 9 });
    if (compressed.length > 0xffffffff) throw new Error(`Compressed ZIP entry is too large: ${file.name}`);
    const checksum = crc32(file.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(file.data.length, 22);
    localHeader.writeUInt16LE(name.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localRecords.push(localHeader, name, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(file.data.length, 24);
    centralHeader.writeUInt16LE(name.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    const unixMode = file.name === 'install-vps.sh' ? 0o100755 : 0o100644;
    centralHeader.writeUInt32LE((unixMode << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    centralRecords.push(centralHeader, name);

    localOffset += localHeader.length + name.length + compressed.length;
    if (localOffset > 0xffffffff) throw new Error('ZIP archive exceeds the classic ZIP size limit.');
  }

  const centralDirectory = Buffer.concat(centralRecords);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(localOffset, 16);
  endRecord.writeUInt16LE(0, 20);
  return Buffer.concat([...localRecords, centralDirectory, endRecord]);
}

function getDosTimestamp(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  };
}

function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
