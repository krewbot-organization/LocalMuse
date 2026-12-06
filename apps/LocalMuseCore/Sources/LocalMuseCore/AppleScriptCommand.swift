import Foundation

/// osascript's command line for a script and the values it reads as `argv`.
public enum AppleScriptCommand {
    /// The values go after "--": one that looks like an option ("-e …") is read as a value, never as more script.
    public static func arguments(_ source: String, _ args: [String]) -> [String] {
        ["-e", source, "--"] + args
    }
}
