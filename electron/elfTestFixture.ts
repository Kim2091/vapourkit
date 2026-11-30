// electron/elfTestFixture.ts
//
// Test-only: builds minimal ELF shared objects for the plugin API inspector.

/**
 * A minimal ELF64 LE shared object: a header, a section header table with a
 * null section, .dynsym and .dynstr. `symbols` are [name, defined].
 */
export function buildElf(symbols: Array<[string, boolean]>): Buffer {
  const names = ['', ...symbols.map(([name]) => name)];
  const strtab = Buffer.from(names.join('\0') + '\0', 'latin1');
  const nameOffsets: number[] = [];
  let offset = 0;
  for (const name of names) { nameOffsets.push(offset); offset += Buffer.byteLength(name, 'latin1') + 1; }

  const dynsym = Buffer.alloc(24 * names.length); // entry 0 is the null symbol
  symbols.forEach(([, defined], i) => {
    const base = 24 * (i + 1);
    dynsym.writeUInt32LE(nameOffsets[i + 1], base);
    dynsym[base + 4] = 0x12; // STB_GLOBAL | STT_FUNC
    dynsym.writeUInt16LE(defined ? 7 : 0, base + 6);
  });

  const header = Buffer.alloc(64);
  header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
  const dynsymOffset = 64;
  const dynstrOffset = dynsymOffset + dynsym.length;
  const shoff = dynstrOffset + strtab.length;
  header.writeBigUInt64LE(BigInt(shoff), 0x28);
  header.writeUInt16LE(64, 0x3a);
  header.writeUInt16LE(3, 0x3c);

  const sections = Buffer.alloc(64 * 3);
  const section = (index: number, type: number, at: number, size: number, link: number) => {
    const base = index * 64;
    sections.writeUInt32LE(type, base + 4);
    sections.writeBigUInt64LE(BigInt(at), base + 24);
    sections.writeBigUInt64LE(BigInt(size), base + 32);
    sections.writeUInt32LE(link, base + 40);
  };
  section(1, 11 /* SHT_DYNSYM */, dynsymOffset, dynsym.length, 2);
  section(2, 3 /* SHT_STRTAB */, dynstrOffset, strtab.length, 0);
  return Buffer.concat([header, dynsym, strtab, sections]);
}
