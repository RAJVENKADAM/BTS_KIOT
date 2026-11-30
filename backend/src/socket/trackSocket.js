/**
 * trackSocket.js — Socket.IO handlers for live bus room events.
 * Clients join validated `preview_<number>` rooms for live locations.
 */
const { getIO } = require("../socket");
const normalizeBusNumber = require("../utils/normalizeBusNumber");
const { logSafeError } = require("../utils/safeErrorLog");
const { logSocketDiagnostic } = require("../utils/socketDiagnostics");
const {
  getSocketAssignmentConfirmation,
  resolveStudentAssignment,
} = require("../services/studentBusAssignment");

// Models are required lazily to avoid importing mongoose before the DB is ready.
const getBus = () => require("../models/Bus");
const getBusLiveLocation = () => require("../models/BusLiveLocation");

function normalizeSocketIdentifier(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const rawIdentifier = String(value);
  if (/[\u0000-\u001f\u007f]/.test(rawIdentifier)) return null;
  const identifier = rawIdentifier.trim();
  if (
    !identifier ||
    identifier.length > 64
  ) {
    return null;
  }
  return identifier;
}

function registerTrackSocketHandlers({
  io = getIO(),
  BusModel = getBus(),
  BusLiveLocationModel = getBusLiveLocation(),
  resolveStudentAssignmentFn = resolveStudentAssignment,
} = {}) {
  if (!io) return;
  const activePreviewLookups = new Map();

  const findActivePreview = async (previewNumber) => {
    let lookup = activePreviewLookups.get(previewNumber);
    if (!lookup) {
      lookup = Promise.resolve()
        .then(() =>
          BusModel.findOne({
            preview_number: previewNumber,
            status: "active",
          })
            .select("_id")
            .lean(),
        )
        .catch((error) => {
          console.error(
            `Preview room validation failed for ${previewNumber}: ${error?.message || error}`,
          );
          throw error;
        });
      activePreviewLookups.set(previewNumber, lookup);
    }

    try {
      return await lookup;
    } finally {
      if (activePreviewLookups.get(previewNumber) === lookup) {
        activePreviewLookups.delete(previewNumber);
      }
    }
  };

  io.on("connection", (socket) => {
    logSocketDiagnostic("server-connected", {
      socketId: socket.id,
      transportType: socket.conn?.transport?.name,
      wasConnected: socket.connected === true,
    });
    socket.conn?.on("close", (reason, description) => {
      logSocketDiagnostic("server-engine-closed", {
        socketId: socket.id,
        disconnectReason: reason,
        disconnectDescription: description,
        transportType: socket.conn?.transport?.name,
        wasConnected: socket.connected === true,
      });
    });
    const authenticatedUserId = String(socket.user.id);
    let locationRequests = 0;
    let locationWindowStarted = Date.now();
    let disconnected = false;
    let disconnectState = null;
    const pendingPreviewRooms = new Map();
    socket.join(`user_${authenticatedUserId}`);
    const isStudent = String(socket.user?.role || "").toLowerCase() === "student";
    const isAdministrator = ["primary_admin", "superadmin"].includes(
      String(socket.user?.role || "").toLowerCase(),
    );

    if (isStudent) {
      void (async () => {
        try {
          let assignment = await resolveStudentAssignmentFn(
            authenticatedUserId,
            { includeStops: false },
          );
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (disconnected || socket.connected === false) return;
            const authorizedBusId =
              assignment.assignmentStatus === "assigned"
                ? String(assignment.effectiveBus?._id || "")
                : "";
            let roomJoinedAt = null;
            const assignedRooms = [...socket.rooms].filter((room) =>
              room.startsWith("assigned_bus_"),
            );
            await Promise.all(
              assignedRooms
                .filter((room) => room !== `assigned_bus_${authorizedBusId}`)
                .map((room) => socket.leave(room)),
            );
            if (authorizedBusId) {
              await socket.join(`assigned_bus_${authorizedBusId}`);
              roomJoinedAt = new Date().toISOString();
            }
            const confirmed = await resolveStudentAssignmentFn(
              authenticatedUserId,
              { includeStops: true },
            );
            const confirmedBusId =
              confirmed.assignmentStatus === "assigned"
                ? String(confirmed.effectiveBus?._id || "")
                : "";
            if (confirmedBusId === authorizedBusId) {
              socket.emit(
                "assigned-bus-update",
                getSocketAssignmentConfirmation(
                  confirmed,
                  socket,
                  roomJoinedAt,
                ),
              );
              return;
            }
            assignment = confirmed;
          }
          throw new Error("Student assignment changed repeatedly during socket setup.");
        } catch (error) {
          logSafeError("Student socket assignment resolution failed", error);
          socket.disconnect(true);
        }
      })();
    }

    socket.on("join-user", (userId) => {
      if (userId && String(userId) === authenticatedUserId) {
        socket.join(`user_${authenticatedUserId}`);
      }
    });
    // Join a room for a specific preview number to receive live updates.
    // Students are subscribed only to the server-resolved effective bus room.
    socket.on("join-bus", async (previewNumber) => {
      if (!isAdministrator) return;
      const identifier = normalizeSocketIdentifier(previewNumber);
      if (!identifier || disconnected) return;
      const room = `preview_${identifier}`;
      if (
        socket.rooms.has(room) ||
        pendingPreviewRooms.has(identifier)
      ) {
        return;
      }

      const joinAttempt = {};
      pendingPreviewRooms.set(identifier, joinAttempt);
      try {
        let bus;
        try {
          bus = await findActivePreview(identifier);
        } catch {
          return;
        }
        if (
          !bus ||
          disconnected ||
          socket.connected === false ||
          pendingPreviewRooms.get(identifier) !== joinAttempt
        ) {
          return;
        }
        await socket.join(room);
        const stillSubscribed =
          !disconnected &&
          socket.connected !== false &&
          pendingPreviewRooms.get(identifier) === joinAttempt;
        if (!stillSubscribed) await socket.leave(room);
      } catch (error) {
        console.error(
          `Preview room join failed for ${identifier}: ${error?.message || error}`,
        );
      } finally {
        if (pendingPreviewRooms.get(identifier) === joinAttempt) {
          pendingPreviewRooms.delete(identifier);
        }
      }
    });

    // Leave a room for a specific preview
    socket.on("leave-bus", async (previewNumber) => {
      if (!isAdministrator) return;
      const identifier = normalizeSocketIdentifier(previewNumber);
      if (!identifier) return;
      pendingPreviewRooms.delete(identifier);
      const room = `preview_${identifier}`;
      try {
        await socket.leave(room);
      } catch (error) {
        console.error(
          `Preview room leave failed for ${identifier}: ${error?.message || error}`,
        );
      }
    });

    // Client requests the latest location for a bus (search by bus_no or preview).
    // Response payload deliberately avoids exposing internal bus_no. Returns previewNumber and location only.
    socket.on("request-bus-location", async (busIdentifier) => {
      if (disconnected) return;
      const identifier = isStudent
        ? null
        : normalizeSocketIdentifier(busIdentifier);
      if (!isStudent && !identifier) return;
      const now = Date.now();
      if (now - locationWindowStarted >= 60_000) {
        locationWindowStarted = now;
        locationRequests = 0;
      }
      locationRequests += 1;
      if (locationRequests > 30) {
        return socket.emit(
          isStudent ? "assigned-bus-update" : "locationUpdate",
          {
            success: false,
            ...(identifier ? { previewNumber: identifier } : {}),
            error: "Too many location requests",
          },
        );
      }
      if (isStudent) {
        try {
          const assignment = await resolveStudentAssignmentFn(
            authenticatedUserId,
            { includeStops: true },
          );
          if (!disconnected && socket.connected !== false) {
            socket.emit(
              "assigned-bus-update",
              assignment.publicSnapshot || getPublicAssignmentSnapshot(assignment),
            );
          }
        } catch (error) {
          logSafeError("Student location reconciliation failed", error);
          if (!disconnected && socket.connected !== false) {
            socket.emit("assigned-bus-update", {
              success: false,
              assignmentStatus: "unavailable",
              gpsStatus: "unavailable",
            });
          }
        }
        return;
      }
      if (!isAdministrator) return;
      try {
        // Resolve bus by bus_no first, then by preview_number.
        let bus = await BusModel.findOne({
            bus_no: normalizeBusNumber(identifier),
        })
            .select("_id bus_no preview_number")
            .lean();
        if (disconnected || socket.connected === false) return;
        if (!bus) {
            bus = await BusModel.findOne({
              preview_number: { $in: [identifier, String(identifier)] },
            })
              .select("_id bus_no preview_number")
              .lean();
            if (disconnected || socket.connected === false) return;
        }
        if (!bus) {
            return socket.emit("locationUpdate", {
              previewNumber: identifier,
              error: "Bus not found",
            });
        }

        const location = await BusLiveLocationModel.findOne({ bus_id: bus._id })
            .select(
              "latitude longitude speed is_online source providerTimestamp locationVersion lastSuccessfulGpsUpdate updatedAt",
            )
          .lean();
        if (disconnected || socket.connected === false) return;

        // Privacy: do NOT send internal bus_no. Use previewNumber only.
        const payload = {
          previewNumber: bus.preview_number ?? null,
          latitude: location ? location.latitude : null,
          longitude: location ? location.longitude : null,
          speed: location ? location.speed : 0,
          status: location && location.is_online ? "online" : "offline",
          source: location && location.source ? location.source : "offline",
          is_online: !!(location && location.is_online),
          lastSuccessfulGpsUpdate: location
            ? location.lastSuccessfulGpsUpdate
            : null,
          providerTimestamp: location?.providerTimestamp ?? null,
          locationVersion:
            location?.locationVersion == null
              ? null
              : String(location.locationVersion),
          lastUpdated: location
            ? location.lastSuccessfulGpsUpdate || location.updatedAt
            : null,
          gpsOfflineThresholdMs:
            Number(process.env.GPS_OFFLINE_THRESHOLD_MS) || 3 * 60 * 1000,
        };

        socket.emit("locationUpdate", payload);
      } catch (err) {
        logSafeError("request-bus-location failed", err);
        if (!disconnected && socket.connected !== false) {
          socket.emit("locationUpdate", { error: "Location is unavailable" });
        }
      }
    });

    socket.on("disconnecting", () => {
      disconnectState = {
        wasConnected: socket.connected === true,
        transportType: socket.conn?.transport?.name,
      };
    });

    socket.on("disconnect", (reason, description) => {
      logSocketDiagnostic("server-disconnected", {
        socketId: socket.id,
        disconnectReason: reason,
        disconnectDescription: description,
        transportType:
          disconnectState?.transportType || socket.conn?.transport?.name,
        wasConnected: disconnectState?.wasConnected ?? false,
      });
      disconnected = true;
      pendingPreviewRooms.clear();
      locationRequests = 0;
      for (const room of [...socket.rooms]) {
        if (room === socket.id) continue;
        try {
          Promise.resolve(socket.leave(room)).catch((error) =>
            logSafeError("Socket room cleanup failed", error),
          );
        } catch (error) {
          logSafeError("Socket room cleanup failed", error);
        }
      }
    });
  });
}

module.exports = { registerTrackSocketHandlers };
