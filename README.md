# lurker-import

Converts your history and settings from other IRC clients into a file you can import into [Lurker](https://github.com/amiantos/lurker).

Supports soju (SQLite), ZNC, Quassel (SQLite), The Lounge and Halloy.

## Usage

Requires Node.js 24 or newer.

```sh
git clone https://github.com/amiantos/lurker-import
cd lurker-import
npm install
npm start -- soju /path/to/main.db
npm start -- znc ~/.znc
npm start -- quassel /path/to/quassel-storage.sqlite
npm start -- thelounge /path/to/thelounge
npm start -- halloy /path/to/halloy
```

For The Lounge, give it the folder with `config.js` in it: `~/.thelounge`, or the folder mounted at `/var/opt/thelounge` in Docker. History comes from its SQLite storage, not the text logs.

For Quassel, give it the core's database, not the client's. A core on PostgreSQL isn't read.

For ZNC, history comes from the log module's files, so there is none unless that module was loaded. Their times have no time zone: `--timezone Europe/Berlin` says which they were written in, when it isn't the ZNC user's own setting or this computer's. Logs kept under a custom path or time format aren't read.

For Halloy, give it the folder with `config.toml` in it. Only history for servers still in `config.toml` comes across, and not for networks reached through a bouncer: import from the bouncer instead.

Stop the other client before you run it, or use a copy of its files.

It asks a few questions and writes a `.lurk` file. To import it, sign in to a new Lurker account and go to Settings > data. The account can't have any networks yet.

The `.lurk` file contains your network passwords in plain text, so delete it when you're done.

Run `npm start -- --help` for all the options.

## License

MPL-2.0
