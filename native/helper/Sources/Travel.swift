// SPDX-License-Identifier: GPL-3.0-or-later
// Travel time: how long a journey takes by car, on foot or by public
// transport, asked of Apple Maps. Places are found by name with MapKit's own
// search, near the Mac where that is known; "from here" is where Core
// Location says the Mac is, which macOS asks the person to allow the first
// time. These are the only requests the helper has go over the network, and
// MapKit makes them, to Apple.

import CoreLocation
import Foundation
import MapKit

enum TravelCommands {
  static func travelTime(_ request: [String: Any]) async throws -> [String: Any] {
    guard let modeName = request["mode"] as? String, let mode = transport(modeName),
      let to = request["to"] as? String, !to.isEmpty
    else { throw HelperFailure(.failed, "Offlane's helper was asked the wrong way.") }
    // JSON's null comes as NSNull, which is no string: from here.
    let fromName = request["from"] as? String

    var here: CLLocation? = nil
    if fromName == nil {
      here = await Here().find()
      if here == nil { return ["status": "no-location"] }
    }
    do {
      let source: MKMapItem
      if let fromName {
        guard let found = try await place(fromName, near: nil) else {
          return ["status": "no-place", "end": "from"]
        }
        source = found
      } else {
        source = MKMapItem(placemark: MKPlacemark(coordinate: here!.coordinate))
      }
      // The destination is looked for near where the journey starts.
      guard let destination = try await place(to, near: source.placemark.coordinate) else {
        return ["status": "no-place", "end": "to"]
      }
      let directions = MKDirections.Request()
      directions.source = source
      directions.destination = destination
      directions.transportType = mode
      let eta: MKDirections.ETAResponse
      do {
        eta = try await withCheckedThrowingContinuation { done in
          MKDirections(request: directions).calculateETA { response, error in
            if let response { done.resume(returning: response) } else { done.resume(throwing: error ?? CancellationError()) }
          }
        }
      } catch let error as MKError where error.code == .directionsNotFound {
        return ["status": "no-route"]
      }
      return [
        "status": "found",
        "seconds": eta.expectedTravelTime,
        "metres": eta.distance,
        "from": fromName == nil ? "Current Location" : name(of: source, otherwise: fromName!),
        "to": name(of: destination, otherwise: to),
      ]
    } catch let failure as HelperFailure {
      throw failure
    } catch {
      throw HelperFailure(.failed, "Apple Maps couldn't be asked. Check you are online.")
    }
  }

  static func transport(_ name: String) -> MKDirectionsTransportType? {
    switch name {
    case "car": return .automobile
    case "walk": return .walking
    case "transit": return .transit
    default: return nil
    }
  }

  /** The best place of that name, near `near` if given; nil for none. */
  static func place(_ query: String, near: CLLocationCoordinate2D?) async throws -> MKMapItem? {
    let search = MKLocalSearch.Request()
    search.naturalLanguageQuery = query
    search.resultTypes = [.address, .pointOfInterest]
    if let near {
      search.region = MKCoordinateRegion(center: near, latitudinalMeters: 200_000, longitudinalMeters: 200_000)
    }
    do {
      return try await withCheckedThrowingContinuation { done in
        MKLocalSearch(request: search).start { response, error in
          if let response { done.resume(returning: response.mapItems.first) } else { done.resume(throwing: error ?? CancellationError()) }
        }
      }
    } catch let error as MKError where error.code == .placemarkNotFound {
      return nil
    }
  }

  static func name(of item: MKMapItem, otherwise: String) -> String {
    let name = item.name ?? item.placemark.title ?? ""
    let tidy = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return tidy.isEmpty || tidy.count > 200 ? otherwise : tidy
  }
}

/**
 * Where the Mac is, once. Core Location answers on the run loop of the
 * thread its manager was made on, so this is made and used on the main
 * actor: the helper's async main runs the main run loop while it waits.
 * Nil where Location Services are off, the person said no, or no answer
 * came in time.
 */
@MainActor
final class Here: NSObject, CLLocationManagerDelegate {
  private let manager = CLLocationManager()
  private var allowed: CheckedContinuation<Bool, Never>?
  private var located: CheckedContinuation<CLLocation?, Never>?

  func find() async -> CLLocation? {
    guard CLLocationManager.locationServicesEnabled() else { return nil }
    manager.delegate = self
    manager.desiredAccuracy = kCLLocationAccuracyHundredMeters
    if manager.authorizationStatus == .notDetermined {
      // Asked the first time only; the person may take a while to answer.
      let answered = await withCheckedContinuation { done in
        allowed = done
        manager.requestWhenInUseAuthorization()
        after(60) { [weak self] in self?.answerAllowed(false) }
      }
      if !answered { return nil }
    }
    guard isAllowed(manager.authorizationStatus) else { return nil }
    return await withCheckedContinuation { done in
      located = done
      manager.requestLocation()
      after(15) { [weak self] in self?.answerLocated(nil) }
    }
  }

  private func isAllowed(_ status: CLAuthorizationStatus) -> Bool {
    status == .authorizedAlways || status == .authorizedWhenInUse
  }

  private func after(_ seconds: Double, _ then: @escaping @MainActor () -> Void) {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { MainActor.assumeIsolated { then() } }
  }

  private func answerAllowed(_ value: Bool) {
    allowed?.resume(returning: value)
    allowed = nil
  }

  private func answerLocated(_ value: CLLocation?) {
    located?.resume(returning: value)
    located = nil
  }

  nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
    let status = manager.authorizationStatus
    MainActor.assumeIsolated {
      if status != .notDetermined { answerAllowed(isAllowed(status)) }
    }
  }

  nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
    let last = locations.last
    MainActor.assumeIsolated { answerLocated(last) }
  }

  nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
    MainActor.assumeIsolated { answerLocated(nil) }
  }
}
