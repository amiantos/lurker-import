# lurker-import

Converts your history and settings from other IRC clients into a file you can import into [Lurker](https://github.com/amiantos/lurker).

Supports soju (SQLite) and The Lounge. Halloy is next.

## Usage

Requires Node.js 24 or newer.

```sh
git clone https://github.com/amiantos/lurker-import
cd lurker-import
npm install
npm start -- soju /path/to/main.db
npm start -- thelounge /path/to/thelounge
```

For The Lounge, give it the folder with `config.js` in it: `~/.thelounge`, or the folder mounted at `/var/opt/thelounge` in Docker. History comes from its SQLite storage, not the text logs.

Stop the other client before you run it, or use a copy of its files.

It asks a few questions and writes a `.lurk` file. To import it, sign in to a new Lurker account and go to Settings > data. The account can't have any networks yet.

The `.lurk` file contains your network passwords in plain text, so delete it when you're done.

Run `npm start -- --help` for all the options.

## License

MPL-2.0
