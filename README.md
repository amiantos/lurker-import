# lurker-import

Converts your history and settings from other IRC clients into a file you can import into [Lurker](https://github.com/amiantos/lurker).

Only soju (SQLite) is supported right now. The Lounge and Halloy are next.

## Usage

Requires Node.js 24 or newer.

```sh
git clone https://github.com/amiantos/lurker-import
cd lurker-import
npm install
npm start -- soju /path/to/main.db
```

Stop soju before you run it, or use a copy of the database from a backup.

It asks a few questions and writes a `.lurk` file. To import it, sign in to a new Lurker account and go to Settings > data. The account can't have any networks yet.

The `.lurk` file contains your network passwords in plain text, so delete it when you're done.

Run `npm start -- --help` for all the options.

## License

MPL-2.0
