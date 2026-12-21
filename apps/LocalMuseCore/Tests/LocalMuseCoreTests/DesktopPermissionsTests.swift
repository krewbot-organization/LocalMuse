import XCTest
@testable import LocalMuseCore

/// Hosted E2E 2026-12-20: Computer use setup granted Accessibility and Screen Recording only, so macOS's
/// "KrewBot wants access to control Finder" came up in the middle of a rename task and stalled it.
final class DesktopPermissionsTests: XCTestCase {
    private func perms(_ ax: MacPermission.State, _ screen: MacPermission.State, _ finder: MacPermission.State,
                       _ folders: [MacPermission.State] = [.on, .on, .on]) -> [MacPermission] {
        ([("accessibility", ax), ("screen-recording", screen), ("automation-finder", finder)]
            + zip(["folder-desktop", "folder-documents", "folder-downloads"], folders)).map {
            MacPermission(id: $0.0, name: $0.0, purpose: "", state: $0.1, howTo: "")
        }
    }

    func testSetupListsWhatARenameNeeds() {
        XCTAssertEqual(MacPermission.desktop, ["accessibility", "screen-recording", "automation-finder",
                                               "folder-desktop", "folder-documents", "folder-downloads"])
    }

    func testSetupAsksForFinderOnceTheOtherTwoAreGranted() {
        XCTAssertEqual(MacPermission.desktopAsk(perms(.on, .on, .notAsked)), "automation-finder")
    }

    func testSetupDoesNotAskEarlyOrAgain() {
        XCTAssertNil(MacPermission.desktopAsk(perms(.off, .on, .notAsked)))
        XCTAssertNil(MacPermission.desktopAsk(perms(.on, .off, .notAsked)))
        for answered in [MacPermission.State.on, .off, .unknown] {
            XCTAssertNil(MacPermission.desktopAsk(perms(.on, .on, answered)))
        }
    }

    /// 2026-12-20: with Finder control allowed, a rename on the Desktop still waited on macOS's prompt for the folder.
    func testSetupThenAsksForEachFolderOnce() {
        XCTAssertEqual(MacPermission.desktopAsk(perms(.on, .on, .on, [.notAsked, .notAsked, .notAsked])), "folder-desktop")
        XCTAssertEqual(MacPermission.desktopAsk(perms(.on, .on, .off, [.on, .off, .notAsked])), "folder-downloads")
        XCTAssertNil(MacPermission.desktopAsk(perms(.off, .on, .on, [.notAsked, .notAsked, .notAsked])))
    }
}
