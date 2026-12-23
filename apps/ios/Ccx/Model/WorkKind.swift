import Foundation

/// What a thread is about, shown as its small icon in the sidebar, the tabs and the phone's list. The raw value is the
/// kind's name on the wire (`set_icon`, a user's choice), so it never changes; the SF Symbol behind it may.
///
/// Rules for the symbols: they exist on macOS 14 and iOS 17, keep their shape at 11 pt, no two kinds share one, and none
/// is a plain circle (circles are statuses: the idle ring, the working pie, "!", ×, ✓).
enum WorkKind: String, CaseIterable, Sendable {
    // Activities
    case fix, test, review, research, experiment, plan, docs, writing, cleanup, refactor, migration, performance
    case release, deploy, build
    // Code and machines
    case git, terminal, config, packages, automation, ai, algorithm, api, server, network, cloud, integration, logs
    case hardware, security, auth
    // Data
    case database, storage, data, files, search
    // Interface
    case design, layout, image, motion, form, keyboard, browser, desktop, mobile, language, accessibility
    // Products and people
    case account, payments, shop, email, chat, notifications, schedule, video, audio, game, map, learning
}

extension WorkKind {
    /// Kinds of one family share a quiet tint, so an icon also reads by colour before by shape.
    enum Family: CaseIterable, Sendable { case activity, code, data, interface, product }

    var family: Family {
        switch self {
        case .fix, .test, .review, .research, .experiment, .plan, .docs, .writing, .cleanup, .refactor, .migration,
             .performance, .release, .deploy, .build: .activity
        case .git, .terminal, .config, .packages, .automation, .ai, .algorithm, .api, .server, .network, .cloud,
             .integration, .logs, .hardware, .security, .auth: .code
        case .database, .storage, .data, .files, .search: .data
        case .design, .layout, .image, .motion, .form, .keyboard, .browser, .desktop, .mobile, .language,
             .accessibility: .interface
        case .account, .payments, .shop, .email, .chat, .notifications, .schedule, .video, .audio, .game, .map,
             .learning: .product
        }
    }
}

/// A thread's icon: its kind of work or, when nothing says what it is about, the plain mark of its thread kind.
enum WorkIcon: Hashable, Sendable {
    case kind(WorkKind)
    case claude, terminal, worktree

    var symbol: String {
        switch self {
        case .kind(let k): k.symbol
        case .claude: "sparkle"
        case .terminal: "apple.terminal"
        case .worktree: "arrow.triangle.branch"
        }
    }

    var scale: Double { if case .kind(let k) = self { k.scale } else { 1 } }

    /// Chosen (by the user, else by Claude; the daemon keeps one of them), else derived from the title and the branch,
    /// else `plain`. A name this version does not know (from a newer one) counts as not chosen.
    static func resolve(chosen: String?, title: String, branch: String?, plain: WorkIcon) -> WorkIcon {
        if let kind = chosen.flatMap(WorkKind.init(rawValue:)) ?? WorkKind.derive(title: title, branch: branch) {
            return .kind(kind)
        }
        return plain
    }

    /// The icon of a thread (derives: keep it, see `ThreadIcons`).
    /// `project`: its project's folder.
    static func of(_ thread: CcxThread, project: String? = nil) -> WorkIcon {
        let shell = isShell(thread)
        return resolve(chosen: thread.icon?.kind, title: shell ? "" : thread.title, branch: shell ? nil : thread.branch,
                       plain: plain(for: thread, project: project))
    }

    /// A terminal that keeps the terminal mark unless an icon was chosen: no claude ran in it ("Dev server" is a shell
    /// first), or its title is the command in the foreground, which would change the icon with every command typed.
    static func isShell(_ thread: CcxThread) -> Bool {
        guard thread.kind == .terminal else { return false }
        return thread.titleSource == .job || (thread.activeSessionID == nil && thread.claudeRunning != true)
    }

    /// The plain mark of a thread: a terminal, a worktree of its own, or Claude in the project folder.
    static func plain(for thread: CcxThread, project: String? = nil) -> WorkIcon {
        if thread.kind == .terminal { return .terminal }
        return thread.isApart(from: project) ? .worktree : .claude
    }
}

extension CcxThread {
    /// Works in a folder other than the project's: the daemon names that one for a thread that has no worktree.
    func isApart(from project: String?) -> Bool {
        if ownsWorktree == true { return true }
        guard let worktreePath, !worktreePath.isEmpty else { return false }
        return worktreePath != project
    }

    /// The icon the user picked for this thread, in words; nil when it is derived, Claude's or unknown here. The only
    /// case in which VoiceOver says it: otherwise the icon repeats the title.
    var pickedIconLabel: String? { icon?.setBy == .user ? icon.flatMap { WorkKind(rawValue: $0.kind) }?.label : nil }
}

/// The icon of every thread, part of the shared state: worked out when a thread arrives and again only when what it
/// comes from changed (a title, not a status), so views just look it up.
struct ThreadIcons: Sendable {
    private struct Source: Equatable, Sendable {
        var title: String
        var branch: String?
        var chosen: String?
        var shell: Bool
        var plain: WorkIcon

        init(_ t: CcxThread, _ project: String?) {
            title = t.title
            branch = t.branch
            chosen = t.icon?.kind
            shell = WorkIcon.isShell(t)
            plain = .plain(for: t, project: project)
        }
    }

    private var held: [String: (source: Source, icon: WorkIcon)] = [:]

    subscript(threadId: String) -> WorkIcon? { held[threadId]?.icon }

    /// `projects`: their folders, by id.
    mutating func load(_ threads: [CcxThread], projects: [String: String]) {
        let ids = Set(threads.map(\.id))
        held = held.filter { ids.contains($0.key) }
        for t in threads { update(t, project: projects[t.projectID]) }
    }

    mutating func update(_ thread: CcxThread, project: String?) {
        let source = Source(thread, project)
        if held[thread.id]?.source != source { held[thread.id] = (source, .of(thread, project: project)) }
    }

    mutating func remove(_ threadId: String) { held[threadId] = nil }
}

// MARK: - Derivation

extension WorkKind {
    /// The kind a title names, else the one its branch names, else nil. Whole words only ("latest" is not "test"),
    /// English and Vietnamese (typed with or without accents). Deterministic and cheap (tens of microseconds), but call it
    /// when a title changes and keep the result, never from a view body.
    ///
    /// Within one text, the subject beats the generic verb: "Fix login redirect" is about login, and a list of fixes
    /// stays tellable apart. In order:
    /// 1. an activity the text starts with: "Research payment providers", "test: retry the upload";
    /// 2. the first subject; of English words side by side the last, their head noun ("login tests" are tests);
    /// 3. the first thing most apps have ("Move orders to the new schema" is about the schema, "Sort the orders" about
    ///    orders), again the last of a pair ("user comments");
    /// 4. the first generic verb ("Fix it", "Write it up").
    /// Words added after the subject therefore rarely change the icon.
    static func derive(title: String, branch: String? = nil) -> WorkKind? {
        match(title) ?? branch.flatMap(match)
    }

    private static func match(_ text: String) -> WorkKind? {
        // A title can be a whole pasted prompt: its beginning says enough.
        let (words, joined) = self.words(text.prefix(200).lowercased())
        var found: [Weight: (term: Term, end: Int)] = [:]
        var i = 0
        scan: while i < words.count {
            for length in stride(from: min(longest[words[i]] ?? 0, words.count - i), through: 1, by: -1) {
                guard joined[(i + 1)..<(i + length)].allSatisfy({ $0 }),
                      let term = terms[words[i..<(i + length)].joined(separator: " ")] else { continue }
                if i == 0, term.weight == .subject, term.kind.isActivity { return term.kind }
                let headNoun = found[term.weight].map {
                    term.weight != .verb && $0.end == i && joined[i] && !$0.term.vietnamese && !term.vietnamese
                }
                if headNoun ?? true { found[term.weight] = (term, i + length) }
                i += length
                continue scan
            }
            i += 1
        }
        return (found[.subject] ?? found[.thing] ?? found[.verb])?.term.kind
    }

    /// The words, and whether each belongs with the one before: only spaces, "-" or "_" between them ("sign-in"), not
    /// punctuation ("Payments: research").
    private static func words(_ text: String) -> (words: [String], joined: [Bool]) {
        var words: [String] = [], joined: [Bool] = []
        var word = "", together = false
        for c in text {
            if c.isLetter || c.isNumber {
                word.append(c)
                continue
            }
            if !word.isEmpty {
                words.append(word)
                joined.append(together)
                word = ""
                together = true
            }
            if !(c.isWhitespace || c == "-" || c == "_") { together = false }
        }
        if !word.isEmpty {
            words.append(word)
            joined.append(together)
        }
        return (words, joined)
    }

    private enum Weight {
        case subject
        /// What nearly every app has ("orders", "users"): the work is often about something else.
        case thing
        /// A verb or a noun nearly any thread could use ("fix", "write"): counts only when nothing says more.
        case verb
    }

    private struct Term {
        var kind: WorkKind
        var weight: Weight
        /// Its head comes first ("kiểm thử đăng nhập"), the other way round from English.
        var vietnamese: Bool
    }

    /// Every word and phrase, and per first word the length of its longest phrase (most words of a title start none).
    private static let (terms, longest) = {
        var out: [String: Term] = [:]
        for kind in allCases {
            let entry = kind.entry
            for (list, weight) in [(entry.words, Weight.subject), (entry.things, .thing), (entry.generic, .verb)] {
                for word in split(list) {
                    let term = Term(kind: kind, weight: weight, vietnamese: !word.allSatisfy(\.isASCII))
                    out[word] = term
                    // Without accents only from two syllables on: "anh" and "tim" alone are other words.
                    if term.vietnamese, word.contains(" ") { out[unaccented(word)] = term }
                }
            }
        }
        var longest: [String: Int] = [:]
        for term in out.keys {
            let words = term.split(separator: " ")
            longest[String(words[0]), default: 0] = max(longest[String(words[0])] ?? 0, words.count)
        }
        return (out, longest)
    }()

    private static func split(_ list: String) -> [String] {
        list.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    }

    static func unaccented(_ s: String) -> String {
        s.folding(options: .diacriticInsensitive, locale: nil).replacingOccurrences(of: "đ", with: "d")
    }

    /// What search compares: no case, no accents ("sua loi" finds "Sửa lỗi"). Lowercase first: Đ has no plain form.
    static func folded(_ s: String) -> String { unaccented(s.lowercased()) }

    /// The kinds the icon picker shows for what is typed: every typed word starts one of the kind's words, with or
    /// without accents. Kinds whose name starts with it come first.
    static func matching(_ query: String) -> [WorkKind] {
        let typed = folded(query).split(separator: " ")
        guard !typed.isEmpty else { return allCases }
        let hits = allCases.filter { kind in
            let words = kind.searchTerms.flatMap { $0.split(separator: " ") }
            return typed.allSatisfy { t in words.contains { $0.hasPrefix(t) } }
        }
        func named(_ kind: WorkKind) -> Bool {
            folded(kind.label).hasPrefix(typed[0]) || kind.rawValue.hasPrefix(typed[0])
        }
        return hits.filter(named) + hits.filter { !named($0) }
    }

    /// Every word and phrase of the kind, without accents (the icon picker's search).
    private var searchTerms: [String] {
        let e = entry
        return ([rawValue, e.label.lowercased()] + Self.split(e.words) + Self.split(e.things) + Self.split(e.generic)).map(Self.unaccented)
    }
}

// MARK: - The table

extension WorkKind {
    struct Entry {
        var symbol: String
        /// What people read (the picker, VoiceOver).
        var label: String
        /// Optical size: wide symbols a little smaller, narrow ones larger, so they weigh the same side by side.
        var scale = 1.0
        /// A title that starts with one of its words is about this activity, whatever follows.
        var activity = false
        var words: String
        /// What nearly every app has: beaten by any of `words`.
        var things = ""
        /// Verbs and nouns nearly any thread could use: they count last.
        var generic = ""
    }

    var symbol: String { entry.symbol }
    var label: String { entry.label }
    var scale: Double { entry.scale }
    var isActivity: Bool { entry.activity }

    var entry: Entry {
        switch self {
        case .fix: Entry(symbol: "ladybug.fill", label: "Bug fix",
            words: "",
            generic: "fix, fixes, fixed, fixing, bug, bugs, bugfix, hotfix, issue, issues, broken, crash, crashes, crashing, error, errors, regression, debug, debugging, repair, fails, failing, sửa lỗi, sửa, lỗi, gỡ lỗi, khắc phục")
        case .test: Entry(symbol: "flask.fill", label: "Tests", activity: true,
            words: "test, tests, testing, e2e, end to end, unit test, unit tests, flaky, qa, coverage, playwright, vitest, jest, pytest, xctest, kiểm thử, kiểm tra, chạy thử")
        case .review: Entry(symbol: "eye.fill", label: "Review", scale: 0.88, activity: true,
            words: "review, reviews, reviewing, code review, audit, feedback, đánh giá, rà soát, xem lại")
        case .research: Entry(symbol: "binoculars.fill", label: "Research", scale: 0.92, activity: true,
            words: "research, investigate, investigating, investigation, compare, comparison, evaluate, evaluation, survey, nghiên cứu, tìm hiểu, điều tra, so sánh, khảo sát",
            generic: "explore, understand, look into, find out, explain, question, questions, giải thích, hỏi")
        case .experiment: Entry(symbol: "lightbulb.fill", label: "Experiment", activity: true,
            words: "experiment, experiments, prototype, prototypes, prototyping, poc, spike, proof of concept, playground, thử nghiệm, thí nghiệm, nguyên mẫu",
            generic: "try, thử")
        case .plan: Entry(symbol: "list.bullet.clipboard.fill", label: "Plan", activity: true,
            words: "plan, plans, planning, roadmap, backlog, todo, todos, requirements, brainstorm, brainstorming, proposal, idea, ideas, kế hoạch, lộ trình, ý tưởng, đề xuất, yêu cầu")
        case .docs: Entry(symbol: "book.closed.fill", label: "Docs", activity: true,
            words: "docs, doc, documentation, document, documents, readme, wiki, manual, handbook, guide, guides, tutorial, tutorials, pdf, report, reports, tài liệu, hướng dẫn, báo cáo",
            things: "markdown")
        case .writing: Entry(symbol: "doc.text.fill", label: "Writing",
            words: "blog, blog post, article, articles, essay, copywriting, release notes, story, letter, bài viết",
            things: "notes, ghi chú",
            generic: "write, writing, draft, rewrite, edit, viết, soạn")
        case .cleanup: Entry(symbol: "scissors", label: "Cleanup", activity: true,
            words: "cleanup, clean up, cleaning, tidy, tidy up, unused, dead code, prune, dọn dẹp, dọn",
            generic: "clean, remove, removing, delete, drop, trim, xóa, xoá")
        case .refactor: Entry(symbol: "square.stack.3d.up.fill", label: "Refactoring", activity: true,
            words: "refactor, refactoring, restructure, reorganize, simplify, architecture, module, modules, monorepo, tái cấu trúc, cấu trúc lại, kiến trúc",
            generic: "rename, extract, split, replace")
        case .migration: Entry(symbol: "truck.box.fill", label: "Migration", scale: 0.9, activity: true,
            words: "migrate, migrates, migrating, migration, migrations, upgrade, upgrades, upgrading, di trú, chuyển đổi, nâng cấp",
            generic: "move, moving, port, convert, switch, di chuyển, chuyển")
        case .performance: Entry(symbol: "bolt.fill", label: "Performance", activity: true,
            words: "performance, perf, speed, speed up, faster, slow, optimize, optimise, optimization, latency, benchmark, benchmarks, profiling, memory leak, memory leaks, bundle size, cold start, concurrency, lag, hiệu năng, hiệu suất, tối ưu, tăng tốc, chậm")
        case .release: Entry(symbol: "shippingbox.fill", label: "Release", activity: true,
            words: "release, releases, releasing, changelog, app store, testflight, notarize, notarization, publish, publishing, phát hành, xuất bản, ra mắt",
            generic: "ship")
        case .deploy: Entry(symbol: "paperplane.fill", label: "Deploy", activity: true,
            words: "deploy, deploys, deploying, deployment, deployments, rollout, rollback, staging, vercel, netlify, triển khai")

        case .build: Entry(symbol: "hammer.fill", label: "Build and CI",
            words: "ci, ci cd, pipeline, pipelines, builds, compile, compiler, xcode, webpack, vite, bundler, bundling, github actions, lint, linter, linting, eslint, biome, prettier, typecheck, type errors, typescript, biên dịch",
            generic: "build, building, xây dựng")
        case .git: Entry(symbol: "arrow.triangle.merge", label: "Git",
            words: "git, github, gitlab, merge, merges, merging, rebase, pull request, pull requests, pr, prs, commit, commits, branch, branches, worktree, worktrees, merge conflict, merge conflicts, cherry pick, diff, diffs, nhánh, gộp nhánh")
        case .terminal: Entry(symbol: "apple.terminal.fill", label: "Terminal",
            words: "terminal, terminals, shell, cli, tmux, bash, zsh, tty, pty, repl, console, command line, dòng lệnh")
        case .config: Entry(symbol: "slider.horizontal.3", label: "Settings and setup",
            words: "config, configs, configuration, settings, setting, preferences, env, feature flag, feature flags, options, yaml, dotfiles, installer, installation, toolchain, cấu hình, cài đặt, thiết lập, tùy chọn, tuỳ chọn",
            generic: "setup, set up, install, chore, maintenance, configure, bảo trì")
        case .packages: Entry(symbol: "puzzlepiece.fill", label: "Packages and plugins", scale: 0.88,
            words: "dependency, dependencies, deps, package, packages, npm, cocoapods, plugin, plugins, extension, extensions, addon, addons, thư viện, phụ thuộc, tiện ích",
            generic: "bump")
        case .automation: Entry(symbol: "gearshape.fill", label: "Automation",
            words: "automation, automate, script, scripts, cron, bot, bots, hook, hooks, job, jobs, queue, queues, worker, workers, workflow, workflows, tự động hóa, tự động hoá, tự động, hàng đợi")
        case .ai: Entry(symbol: "brain.fill", label: "AI",
            words: "ai, llm, llms, ml, machine learning, prompt, prompts, embedding, embeddings, rag, agent, agents, subagent, subagents, mcp, chatbot, inference, fine tune, fine tuning, classifier, trí tuệ nhân tạo, học máy, mô hình")
        case .algorithm: Entry(symbol: "sum", label: "Algorithms",
            words: "algorithm, algorithms, math, parser, parsers, parsing, regex, tokenizer, sorting, thuật toán, toán")
        case .api: Entry(symbol: "curlybraces", label: "API",
            words: "api, apis, rest, graphql, grpc, endpoint, endpoints, json, sdk, sdks, openapi, trpc, protocol")
        case .server: Entry(symbol: "server.rack", label: "Server",
            words: "server, servers, backend, daemon, microservice, microservices, nginx, rate limit, rate limits, rate limiting, máy chủ")
        case .network: Entry(symbol: "wifi", label: "Network",
            words: "network, networking, http, https, websocket, websockets, socket, sockets, tcp, dns, proxy, vpn, ssh, offline, wifi, reconnect, mạng, kết nối",
            things: "retry, retries, retrying, backoff, timeout, timeouts")
        case .cloud: Entry(symbol: "cloud.fill", label: "Cloud and containers", scale: 0.92,
            words: "cloud, icloud, aws, gcp, azure, infra, infrastructure, terraform, cloudflare, s3, serverless, lambda, docker, docker image, docker images, container, containers, kubernetes, k8s, helm, đám mây, hạ tầng")
        case .integration: Entry(symbol: "link", label: "Integrations and sync",
            words: "integration, integrations, webhook, webhooks, slack, sync, syncing, synchronization, link, links, url, urls, deep link, deep links, đồng bộ, tích hợp, liên kết",
            generic: "integrate, connect")
        case .logs: Entry(symbol: "waveform.path.ecg", label: "Monitoring",
            words: "log, logs, logging, monitoring, monitor, observability, tracing, telemetry, sentry, uptime, incident, incidents, outage, downtime, postmortem, nhật ký, giám sát, theo dõi, sự cố")
        case .hardware: Entry(symbol: "cpu.fill", label: "Hardware",
            words: "hardware, firmware, embedded, cpu, gpu, arduino, driver, drivers, kernel, sensor, sensors, bluetooth, robot, robots, iot, phần cứng, cảm biến")
        case .security: Entry(symbol: "lock.shield.fill", label: "Security",
            words: "security, secure, security audit, security review, vulnerability, vulnerabilities, cve, encryption, encrypt, xss, csrf, permission, permissions, firewall, privacy, secrets, certificate, certificates, signing key, signing keys, bảo mật, an ninh, mã hóa, mã hoá, phân quyền, quyền riêng tư")
        case .auth: Entry(symbol: "key.fill", label: "Sign-in", scale: 1.05,
            words: "auth, authentication, authorization, login, logins, logout, log in, log out, signin, signup, sign in, sign up, sign out, oauth, sso, password, passwords, passkey, passkeys, access token, access tokens, 2fa, mfa, two factor, credentials, đăng nhập, đăng ký, đăng xuất, mật khẩu, xác thực",
            things: "session, sessions, token, tokens")

        case .database: Entry(symbol: "cylinder.split.1x2.fill", label: "Database",
            words: "database, databases, db, sql, sqlite, postgres, postgresql, mysql, mongodb, mongo, redis, query, queries, schema, schemas, orm, prisma, drizzle, cơ sở dữ liệu, truy vấn")
        case .storage: Entry(symbol: "internaldrive.fill", label: "Storage",
            words: "storage, disk, cache, caches, caching, backup, backups, filesystem, lưu trữ, sao lưu, bộ nhớ đệm")
        case .data: Entry(symbol: "chart.bar.fill", label: "Data and charts",
            words: "data, dataset, datasets, analytics, dashboard, dashboards, chart, charts, graph, graphs, metrics, statistics, stats, etl, data pipeline, spreadsheet, spreadsheets, csv, excel, dữ liệu, số liệu, thống kê, biểu đồ, phân tích, bảng tính")
        case .files: Entry(symbol: "folder.fill", label: "Files",
            words: "file, files, folder, folders, directory, directories, upload, uploads, download, downloads, attachment, attachments, zip, tệp, tập tin, thư mục, tải lên, tải xuống, đính kèm",
            generic: "import, export")
        case .search: Entry(symbol: "magnifyingglass", label: "Search",
            words: "search, searching, filter, filters, autocomplete, seo, tìm kiếm, bộ lọc",
            generic: "find, tìm")

        case .design: Entry(symbol: "paintpalette.fill", label: "Design",
            words: "design, designs, redesign, ui, ux, design system, design token, design tokens, figma, css, style, styles, styling, color, colors, theme, themes, dark mode, light mode, font, fonts, typography, mockup, mockups, giao diện, thiết kế, màu sắc, chế độ tối, phông chữ, kiểu chữ")
        case .layout: Entry(symbol: "rectangle.3.group.fill", label: "Interface parts", scale: 0.88,
            words: "layout, layouts, sidebar, navbar, navigation, menu, menus, header, footer, toolbar, tab, tabs, tab bar, component, components, modal, dialog, dialogs, button, buttons, widget, widgets, screen, screens, responsive, tooltip, tooltips, pagination, empty state, empty states, bố cục, thanh bên, điều hướng, thành phần, màn hình, nút, phân trang",
            things: "list, lists, feed, column, columns, danh sách")
        case .image: Entry(symbol: "photo.fill", label: "Images",
            words: "image, images, photo, photos, icon, icons, logo, logos, picture, pictures, avatar, avatars, screenshot, screenshots, thumbnail, thumbnails, svg, illustration, illustrations, camera, gallery, hình ảnh, ảnh, biểu tượng, chụp màn hình, ảnh chụp màn hình")
        case .motion: Entry(symbol: "cursorarrow.motionlines", label: "Motion and gestures",
            words: "animation, animations, transition, transitions, motion, gesture, gestures, drag, drag and drop, scroll, scrolling, hiệu ứng, chuyển động, cuộn")
        case .form: Entry(symbol: "character.cursor.ibeam", label: "Forms and editing",
            words: "form, forms, field, fields, text field, validation, editor, editors, input, inputs, composer, syntax highlighting, biểu mẫu, nhập liệu",
            things: "undo, redo, hoàn tác")
        case .keyboard: Entry(symbol: "keyboard.fill", label: "Keyboard", scale: 0.92,
            words: "keyboard, shortcut, shortcuts, hotkey, hotkeys, keybinding, keybindings, key binding, key bindings, ime, telex, bàn phím, phím tắt, bộ gõ")
        case .browser: Entry(symbol: "macwindow", label: "Web",
            words: "web, website, websites, site, browser, browsers, chrome, safari, firefox, page, pages, landing page, homepage, html, frontend, react, nextjs, vue, svelte, trang web, trang chủ, trình duyệt")
        case .desktop: Entry(symbol: "desktopcomputer", label: "Desktop",
            words: "desktop, mac, macos, window, windows, linux, electron, menu bar, máy tính, cửa sổ")
        case .mobile: Entry(symbol: "iphone", label: "Mobile",
            words: "mobile, ios, iphone, ipad, android, phone, phones, flutter, react native, điện thoại, di động")
        case .language: Entry(symbol: "character.bubble.fill", label: "Languages",
            words: "i18n, l10n, localization, localisation, localize, locale, locales, rtl, right to left, translation, translations, translate, language, languages, bản dịch, dịch, ngôn ngữ, đa ngôn ngữ, tiếng việt, tiếng anh")
        case .accessibility: Entry(symbol: "figure.arms.open", label: "Accessibility",
            words: "accessibility, a11y, voiceover, screen reader, screen readers, trợ năng, khả năng tiếp cận")

        case .account: Entry(symbol: "person.fill", label: "People", scale: 1.05,
            words: "account, accounts, profile, profiles, onboarding, tài khoản, hồ sơ",
            things: "user, users, member, members, team, teams, customer, customers, contact, contacts, người dùng, khách hàng, thành viên")
        case .payments: Entry(symbol: "creditcard.fill", label: "Payments",
            words: "payment, payments, billing, invoice, invoices, stripe, subscription, subscriptions, pricing, refund, refunds, receipt, receipts, tax, taxes, thanh toán, hóa đơn, hoá đơn, hoàn tiền, thuê bao",
            things: "transaction, transactions, giao dịch")
        case .shop: Entry(symbol: "cart.fill", label: "Shop",
            words: "checkout, cart, shop, catalog, ecommerce, inventory, shipping, giỏ hàng, cửa hàng, kho hàng",
            things: "orders, product, products, đơn hàng, sản phẩm")
        case .email: Entry(symbol: "envelope.fill", label: "Email",
            words: "email, emails, mail, inbox, smtp, newsletter, newsletters, thư điện tử, hộp thư")
        case .chat: Entry(symbol: "bubble.left.fill", label: "Chat",
            words: "chat, chats, messaging, sms, trò chuyện",
            things: "message, messages, comment, comments, conversation, conversations, tin nhắn, bình luận")
        case .notifications: Entry(symbol: "bell.fill", label: "Notifications",
            words: "notification, notifications, alert, alerts, push, push notification, push notifications, toast, toasts, thông báo, cảnh báo",
            things: "badge, badges")
        case .schedule: Entry(symbol: "calendar", label: "Schedule",
            words: "calendar, calendars, schedule, schedules, scheduling, scheduler, booking, bookings, reminder, reminders, timezone, timezones, time zone, time zones, date picker, timer, timers, countdown, deadline, lịch, đặt lịch, lịch trình, nhắc nhở, múi giờ")
        case .video: Entry(symbol: "film.fill", label: "Video",
            words: "video, videos, movie, movies, clip, clips, recording, recordings, streaming, phim, quay phim")
        case .audio: Entry(symbol: "music.note", label: "Audio", scale: 1.08,
            words: "audio, music, sound, sounds, voice, podcast, podcasts, song, songs, âm thanh, âm nhạc, nhạc, bài hát, giọng nói")
        case .game: Entry(symbol: "gamecontroller.fill", label: "Games", scale: 0.88,
            words: "game, games, gameplay, unity, godot, trò chơi")
        case .map: Entry(symbol: "map.fill", label: "Maps",
            words: "map, maps, location, locations, geolocation, gps, travel, trip, bản đồ, vị trí, du lịch")
        case .learning: Entry(symbol: "graduationcap.fill", label: "Learning", scale: 0.88, activity: true,
            words: "learn, learning, course, courses, lesson, lessons, homework, quiz, quizzes, exam, khóa học, khoá học, bài học, bài tập")
        }
    }
}
