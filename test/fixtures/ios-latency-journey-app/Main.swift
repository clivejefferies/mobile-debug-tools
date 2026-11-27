import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = FixtureController()
        window.makeKeyAndVisible()
        self.window = window
        return true
    }
}

final class FixtureController: UIViewController {
    private let stack = UIStackView()
    private var active = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        stack.axis = .vertical
        stack.spacing = 20
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 32),
            stack.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -32)
        ])
        if let address = ProcessInfo.processInfo.environment["LATENCY_FIXTURE_URL"],
           let url = URL(string: address) {
            load(url)
        } else {
            home()
        }
    }

    private func screen(_ id: String) {
        stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
        label(id, id)
    }

    private func label(_ id: String, _ text: String) {
        let label = UILabel()
        label.text = text
        label.isAccessibilityElement = true
        label.accessibilityIdentifier = id
        stack.addArrangedSubview(label)
    }

    private func button(_ id: String, action: @escaping () -> Void) {
        let button = UIButton(type: .system)
        button.setTitle(id, for: .normal)
        button.accessibilityIdentifier = id
        button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        button.addAction(UIAction { _ in action() }, for: .touchUpInside)
        stack.addArrangedSubview(button)
    }

    private func home() {
        screen("home-screen")
        button("saved-session") { [weak self] in self?.detail() }
    }

    private func detail() {
        screen(active ? "active-detail" : "idle-detail")
        button(active ? "deactivate" : "activate") { [weak self] in
            guard let self else { return }
            self.active.toggle()
            self.detail()
        }
        button("home") { [weak self] in self?.home() }
        button("stop") { [weak self] in self?.screen("stopped") }
    }

    private func load(_ url: URL) {
        screen("loading")
        let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 45)
        URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
            let value = data.flatMap { String(data: $0, encoding: .utf8) }
            let success = (response as? HTTPURLResponse)?.statusCode == 200
            DispatchQueue.main.async {
                guard let self else { return }
                guard success, let value else {
                    self.screen("network-error")
                    return
                }
                self.screen("ready")
                self.label("value", value)
            }
        }.resume()
    }
}
