// The share sheet entry "MajesticTab". It only leaves the shared file in the app group's Inbox; the app takes it from
// there the next time it is in front (src-tauri/src/shared_inbox.rs). A share extension may not open its app.
import UIKit

private let appGroup = "group.net.zathu.majestictab"
private let types = ["net.zathu.majestictab.mpak", "net.zathu.majestictab.guitarpro"]
private let extensions = ["mpak", "gp", "gp3", "gp4", "gp5", "gpx"]

final class ShareViewController: UIViewController {
    private var started = false

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if started { return }
        started = true

        let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? []).flatMap { $0.attachments ?? [] }
        for provider in providers {
            if let type = types.first(where: { provider.hasItemConformingToTypeIdentifier($0) }) {
                // The file at `url` is removed when this closure returns, so it is copied inside it
                provider.loadFileRepresentation(forTypeIdentifier: type) { url, _ in
                    let saved = url.map { self.save($0, suggested: provider.suggestedName) } ?? false
                    DispatchQueue.main.async { self.report(saved) }
                }
                return
            }
        }
        report(false)
    }

    private func save(_ url: URL, suggested: String?) -> Bool {
        let files = FileManager.default
        guard let container = files.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else { return false }
        var name = url.lastPathComponent
        if !extensions.contains(url.pathExtension.lowercased()), let suggested { name = suggested }
        let inbox = container.appendingPathComponent("Inbox", isDirectory: true)
        let id = UUID().uuidString
        // Written under a dot name and then renamed, so the app never takes half a file
        let partial = inbox.appendingPathComponent("." + id, isDirectory: true)
        do {
            try files.createDirectory(at: partial, withIntermediateDirectories: true)
            try files.copyItem(at: url, to: partial.appendingPathComponent(name))
            try files.moveItem(at: partial, to: inbox.appendingPathComponent(id, isDirectory: true))
            return true
        } catch {
            try? files.removeItem(at: partial)
            return false
        }
    }

    private func report(_ saved: Bool) {
        let alert = UIAlertController(
            title: saved ? "Sent to MajesticTab" : "Could not send that file",
            message: saved ? "Open MajesticTab to see it." : "Save it to Files, then open it from there.",
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default) { _ in
            self.extensionContext?.completeRequest(returningItems: nil)
        })
        present(alert, animated: true)
    }
}
