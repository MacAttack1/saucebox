// Saucebox share extension: TikTok / Instagram / YouTube / Safari → Share → Saucebox.
// Hands the shared link (or text) to the main app via saucebox://import?url=…
import UIKit
import UniformTypeIdentifiers

class ShareViewController: UIViewController {

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .clear
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        collectSharedContent { [weak self] url, text in
            guard let self = self else { return }
            var comps = URLComponents()
            comps.scheme = "saucebox"
            comps.host = "import"
            var items: [URLQueryItem] = []
            if let url = url { items.append(URLQueryItem(name: "url", value: url)) }
            if let text = text, !text.isEmpty { items.append(URLQueryItem(name: "text", value: String(text.prefix(6000)))) }
            comps.queryItems = items
            if let deepLink = comps.url, !items.isEmpty {
                self.openMainApp(deepLink)
            }
            self.extensionContext?.completeRequest(returningItems: nil, completionHandler: nil)
        }
    }

    /// Pulls the first URL and any text out of what the source app shared.
    private func collectSharedContent(_ done: @escaping (String?, String?) -> Void) {
        let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? [])
            .flatMap { $0.attachments ?? [] }
        var foundURL: String?
        var foundText: String?
        let group = DispatchGroup()
        let urlType = UTType.url.identifier
        let textType = UTType.plainText.identifier

        for p in providers {
            if p.hasItemConformingToTypeIdentifier(urlType) {
                group.enter()
                p.loadItem(forTypeIdentifier: urlType, options: nil) { item, _ in
                    if let u = item as? URL, foundURL == nil { foundURL = u.absoluteString }
                    else if let s = item as? String, foundURL == nil { foundURL = s }
                    group.leave()
                }
            } else if p.hasItemConformingToTypeIdentifier(textType) {
                group.enter()
                p.loadItem(forTypeIdentifier: textType, options: nil) { item, _ in
                    if let s = item as? String { foundText = (foundText.map { $0 + "\n" } ?? "") + s }
                    group.leave()
                }
            }
        }
        group.notify(queue: .main) { done(foundURL, foundText) }
    }

    /// Extensions can't call UIApplication APIs directly (APPLICATION_EXTENSION_API_ONLY = YES),
    /// so find the app object in the responder chain and call openURL:options:completionHandler:
    /// through the Objective-C runtime.
    private func openMainApp(_ url: URL) {
        let selector = NSSelectorFromString("openURL:options:completionHandler:")
        typealias OpenURLFn = @convention(c) (AnyObject, Selector, NSURL, NSDictionary, AnyObject?) -> Void
        var responder: UIResponder? = self
        while let r = responder {
            if let appClass = NSClassFromString("UIApplication"), r.isKind(of: appClass), r.responds(to: selector) {
                let imp = r.method(for: selector)
                let open = unsafeBitCast(imp, to: OpenURLFn.self)
                open(r, selector, url as NSURL, NSDictionary(), nil)
                return
            }
            responder = r.next
        }
    }
}
