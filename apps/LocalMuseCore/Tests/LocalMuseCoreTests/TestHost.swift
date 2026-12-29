// Where the tests run. GitHub's Intel macOS runners are virtual machines without a Metal GPU, and SwiftUI's
// ImageRenderer stops the whole test process there (a Metal assertion, signal 6). Every Mac the app supports (macOS 14+)
// has a Metal GPU, so only the tests that draw with ImageRenderer are skipped, and only in an Intel virtual machine.
import Foundation
import XCTest

enum TestHost {
    /// An Intel Mac virtual machine: the hypervisor flag is set and the process runs on x86_64.
    static let intelVirtualMachine: Bool = {
        #if arch(x86_64)
        var vm: Int32 = 0
        var size = MemoryLayout<Int32>.size
        return sysctlbyname("kern.hv_vmm_present", &vm, &size, nil, 0) == 0 && vm == 1
        #else
        return false
        #endif
    }()

    /// Skips a test that draws with ImageRenderer where it can't (see above), with the reason in the test log.
    static func skipImageRendererWithoutGPU() throws {
        try XCTSkipIf(intelVirtualMachine, "ImageRenderer needs a Metal GPU, which this Intel virtual machine doesn't have")
    }
}
