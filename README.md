# Deps Versions

[![CI](https://github.com/deps-app/versions/actions/workflows/test.yml/badge.svg)](https://github.com/deps-app/versions/actions/workflows/test.yml)

Versions is a tool for tracking your Clojure project's dependencies. You can add a badge to your GitHub README to show whether your dependencies are current or out of date. It supports Leiningen, Boot, and deps.edn.

Visit [Deps Versions](https://versions.deps.co/) and enter the GitHub owner and repository name to get a report and badge snippets. See [Elastisch](https://versions.deps.co/clojurewerkz/elastisch) for an example.

The TypeScript service runs on Cloudflare Workers. It serves the homepage and static files through Workers Static Assets and caches dependency reports, badges, and upstream metadata. See [DEVELOPERS.md](DEVELOPERS.md) for local setup, caching, deployment, and rollback.

Versions is based off the fine work that [Hashobject](http://hashobject.com) has done on [Jarkeeper](https://github.com/hashobject/jarkeeper.com). Versions was forked and launched after the Jarkeeper service stopped running in late 2017.

If you find Deps Versions useful, consider looking at [Deps](https://www.deps.co) for your private Maven repository hosting. Thanks! 

## Inspirations

  * https://github.com/xsc/ancient-clj
  * https://github.com/rodnaph/clj-deps
  * https://david-dm.org
  * https://gemnasium.com/

## Contributing

See [CONTRIBUTING.md](/CONTRIBUTING.md) for notes on how to contribute, and [DEVELOPERS.md](/DEVELOPERS.md) for notes on how to setup a development environment. 

## License

Copyright © 2013-2017 Hashobject Ltd (team@hashobject.com), 2017 [Deps](https://www.deps.co).

Distributed under the [Eclipse Public License](http://opensource.org/licenses/eclipse-1.0).
