// The share sheet entry "MajesticTab". It leaves the shared file in the app group's Inbox and opens the app, which takes
// it from there (src-tauri/src/shared_inbox.rs). iOS gives a share extension no supported way to open its app: see openApp.
import UIKit

private let appGroup = "group.net.zathu.majestictab"
private let types = ["net.zathu.majestictab.mpak", "net.zathu.majestictab.guitarpro", "public.audio"]
private let extensions = ["mpak", "gp", "gp3", "gp4", "gp5", "gpx", "mp3", "m4a", "aac", "ogg", "opus", "flac", "wav"]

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
                    DispatchQueue.main.async { if saved { self.openApp() } else { self.report(false) } }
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

    // The UIApplication at the end of the responder chain opens our own scheme. This is unsupported by Apple, so when it
    // does not work the person is told to open the app, which finds the file all the same.
    private func openApp() {
        var responder: UIResponder? = self
        while let current = responder {
            if let application = current as? UIApplication, let url = URL(string: "majestictab://shared") {
                application.open(url, options: [:]) { opened in
                    if opened { self.extensionContext?.completeRequest(returningItems: nil) } else { self.report(true) }
                }
                return
            }
            responder = current.next
        }
        report(true)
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
