// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs';
import path from 'node:path';

const CONF = `// WARNING: do not edit while ZNC is running
Version = 1.10.1
<Listener l>
	Port = 6697
	SSL = true
</Listener>
LoadModule = log

<User alice>
	Nick = Alice
	AltNick = Alice_
	Ident = alice
	RealName = Alice A
	Timezone = America/New_York
	LoadModule = chansaver

	<Network libera>
		Nick = Alice
		IRCConnectEnabled = on
		TrustAllCerts = false
		LoadModule = sasl
		LoadModule = nickserv
		LoadModule = perform #chan
		Server = irc.libera.chat +6697 srv pass
		Server = irc.eu.libera.chat +6697

		<Chan #Lurker>
			Key = sekrit
		</Chan>
		<Chan #quiet>
			Detached = true
		</Chan>
		<Chan #off>
			Disabled = on
		</Chan>
	</Network>

	<Network plain>
		Nick = alice2
		IRCConnectEnabled = false
		LoadModule = cert
		Server = irc.plain.example 7000
		/* an old one
		Server = irc.old.example 6667
		*/
		<Chan plain>
		</Chan>
	</Network>

	<Network certnet>
		TrustAllCerts = true
		LoadModule = cert
		LoadModule = sasl
		Server = irc.cert.example +6697
	</Network>

	<Network empty>
	</Network>

	<Pass password>
		Hash = abc
		Method = SHA256
		Salt = xyz
	</Pass>
</User>

<User bob>
	Nick = bob
	<Network bobnet>
		Server = irc.bob.example 6667
	</Network>
</User>
`;

const PEM = `-----BEGIN PRIVATE KEY-----
KEY
-----END PRIVATE KEY-----
-----BEGIN CERTIFICATE-----
CERT
-----END CERTIFICATE-----
`;

/** A registry file as MCString::WriteToDisk writes one. */
function registry(file: string, values: Record<string, string>): void {
  const encode = (text: string): string =>
    [...Buffer.from(text, 'utf8')]
      .map((byte) =>
        /[0-9A-Za-z]/.test(String.fromCharCode(byte))
          ? String.fromCharCode(byte)
          : `%${byte.toString(16).padStart(2, '0')};`,
      )
      .join('');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const lines = Object.entries(values).map(([key, value]) => `${encode(key)} ${encode(value)}\n`);
  fs.writeFileSync(file, lines.join(''));
}

function log(dir: string, window: string, day: string, lines: (string | Buffer)[]): void {
  fs.mkdirSync(path.join(dir, window), { recursive: true });
  const bytes = Buffer.concat(
    lines.map((line) => Buffer.concat([Buffer.from(line), Buffer.from('\n')])),
  );
  fs.writeFileSync(path.join(dir, window, `${day}.log`), bytes);
}

/** alice: libera with logs in the user's own log folder (a channel, a channel
 *  she left, two DMs), and two more networks. bob's must never show in hers. */
export function writeZncFixture(dir: string): void {
  fs.mkdirSync(path.join(dir, 'configs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'configs', 'znc.conf'), CONF);
  const alice = path.join(dir, 'users', 'alice');
  const libera = path.join(alice, 'networks', 'libera', 'moddata');
  registry(path.join(libera, 'sasl', '.registry'), { username: 'alice', password: 'hunter 2' });
  registry(path.join(libera, 'nickserv', '.registry'), { Password: 'nick$$p$&w' });
  registry(path.join(libera, 'perform', '.registry'), {
    Perform: 'PRIVMSG Q :hi there\nMODE %nick% +g\nPRIVMSG bot :login %user%',
  });
  // certnet: a certificate, and a password for when the server won't take it.
  registry(path.join(alice, 'networks', 'certnet', 'moddata', 'sasl', '.registry'), {
    username: 'alice',
    password: 'fallback',
    mechanisms: 'EXTERNAL PLAIN',
  });
  // plain: unloaded long ago, its settings still on disk.
  registry(path.join(alice, 'networks', 'plain', 'moddata', 'nickserv', '.registry'), {
    Password: 'stale',
  });
  fs.mkdirSync(path.join(alice, 'networks', 'certnet', 'moddata', 'cert'), { recursive: true });
  fs.writeFileSync(path.join(alice, 'networks', 'certnet', 'moddata', 'cert', 'user.pem'), PEM);
  fs.mkdirSync(path.join(alice, 'networks', 'plain', 'moddata', 'cert'), { recursive: true });
  fs.writeFileSync(path.join(alice, 'networks', 'plain', 'moddata', 'cert', 'user.pem'), PEM);

  const logs = path.join(alice, 'moddata', 'log', 'libera');
  // New York is UTC-5 in December and UTC-4 in July.
  log(logs, '#lurker', '2026-07-01', [
    '[09:00:00] *** Joins: dave (d@h) dave_acct',
    '[09:00:01] <dave> summer chat',
  ]);
  log(logs, '#lurker', '2026-12-10', [
    '[08:00:00] <dave> old chat',
    '[08:00:01] *** Alice_ was kicked by op (bye)',
    "[08:00:02] *** dave changes topic to 'the 'new' topic'",
    '[08:00:03] *** Quits: dave (d@h) (gone fishing)',
    '[08:00:04] *** ChanServ sets mode: +o-b dave *!*@x',
    '[08:00:05] * Alice_ waves',
    '[08:00:06] *** Parts: dave (d@h) ()',
    '[08:00:07] *** dave is now known as dave2',
    '[08:00:08] -dave- a notice',
    Buffer.from('[08:00:09] <dave> caf\xe9', 'latin1'),
    '[08:00:10] something the module never writes',
    'a line with no time',
    '[23:30:00] <Alice> late at night',
  ]);
  log(logs, '#gone', '2026-12-10', ['[08:00:05] <dave> left this one']);
  log(logs, 'carol[]', '2026-12-09', ['[12:00:00] <Carol[]> hey', '[12:00:01] <AliceOld> yo']);
  log(logs, 'erin', '2026-01-05', ['[12:00:00] <Erin> long ago']);
  log(logs, 'status', '2026-12-10', ['[08:00:00] Connected to IRC (irc.libera.chat +6697)']);
  // On a network with a nick of its own, the user's nick is somebody else's.
  log(path.join(alice, 'moddata', 'log', 'plain'), '#plain', '2026-12-08', [
    '[10:00:00] <Alice> not her here',
    '[10:00:01] <alice2> her here',
  ]);
  // A second place the log module may have written, for the same network.
  const netLogs = path.join(alice, 'networks', 'libera', 'moddata', 'log');
  log(netLogs, '#lurker', '2026-12-11', [
    '[01:00:00] <dave> newest',
    '[01:00:01] *** Alice is now known as Ally',
    '[01:00:02] <Ally> renamed',
  ]);
  // The module moved from one place to the other in the middle of a day.
  log(netLogs, '#lurker', '2026-12-10', [
    // Written to both folders while both were loaded.
    '[08:00:00] <dave> old chat',
    '[08:00:05] <dave> from the other folder',
  ]);
  // A nick with a backslash, which the module files under a dash.
  log(logs, 'fr-ed', '2026-12-09', ['[13:00:00] <Fr\\ed> hi', '[13:00:01] <Alice> hi fred']);
  log(path.join(dir, 'users', 'bob', 'moddata', 'log', 'bobnet'), '#bob', '2026-12-10', [
    '[08:00:00] <eve> bob only',
  ]);
}
