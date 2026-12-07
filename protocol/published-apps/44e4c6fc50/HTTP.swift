// A snapshot of published iPhone build 12's HTTP.swift (commit 44e4c6fc50), comments removed: kept until that build is retired.
import Foundation

public struct PairRequest: Codable, Hashable, Sendable {
    public var code: String
    public var name: String
    public var platform: Platform
    public var deviceKey: PublicJWK?
    public var proof: String?
}

public struct PairResponse: Codable, Hashable, Sendable {
    public var device: Device
    public var token: String
    public var serverId: String
    public var assistantName: String
    public var relay: PairRelayRoute?
}

public struct PairRelayRoute: Codable, Hashable, Sendable {
    public var url: String
    public var aid: String
    public var key: PublicJWK
    public var pass: String
}

public struct UploadResponse: Codable, Hashable, Sendable { public var attachment: Attachment }

public struct Health: Codable, Hashable, Sendable {
    public var ok: Bool
    public var serverId: String
}

public struct HttpError: Codable, Hashable, Sendable { public var error: String }
