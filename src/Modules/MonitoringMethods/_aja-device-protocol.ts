// Pure AJA REST protocol helpers for the AJA device check (see aja-device.ts):
// parameter replies, the desc.json descriptor table and the base64 protobuf
// Alarm messages.

export interface AjaParam {
  Name: string;
  Value: string;
  ValueName: string;
}

/** One `/config?action=get` reply, or null when it is not one (wrong name, not JSON). */
export function ParseParamReply(Body: string, Expected: string): AjaParam | null {
  let Json: unknown;
  try {
    Json = JSON.parse(Body);
  } catch {
    return null;
  }
  if (!Json || typeof Json !== 'object' || Array.isArray(Json)) return null;
  const Obj = Json as Record<string, unknown>;
  if (typeof Obj.name !== 'string' || Obj.name !== Expected) return null;
  if (Obj.value === undefined || Obj.value === null) return null;
  return {
    Name: Obj.name,
    Value: String(Obj.value),
    ValueName: Obj.value_name == null ? '' : String(Obj.value_name),
  };
}

export interface AjaDescriptors {
  /** Every eParamID the device describes. */
  Params: Set<string>;
  /** The alarm parameters (protobuf `/alarm.proto`), in descriptor order. */
  Alarms: string[];
}

/** Read desc.json. Null when it is not a descriptor array. */
export function ParseDescriptors(Body: string): AjaDescriptors | null {
  let Json: unknown;
  try {
    Json = JSON.parse(Body);
  } catch {
    return null;
  }
  if (!Array.isArray(Json)) return null;
  const Params = new Set<string>();
  const Alarms: string[] = [];
  for (const Entry of Json) {
    if (!Entry || typeof Entry !== 'object') continue;
    const Desc = Entry as Record<string, unknown>;
    const Id = typeof Desc.param_id === 'string' ? Desc.param_id : '';
    if (!Id.startsWith('eParamID_')) continue;
    Params.add(Id);
    let ContentType = '';
    let ProtoMessage = '';
    if (Array.isArray(Desc.string_attributes)) {
      for (const Attr of Desc.string_attributes as Array<Record<string, unknown>>) {
        if (!Attr || typeof Attr !== 'object') continue;
        if (Attr.name === 'Content-Type') ContentType = String(Attr.value ?? '');
        else if (Attr.name === 'protobuf_message') ProtoMessage = String(Attr.value ?? '');
      }
    }
    if (
      ContentType.toLowerCase() === 'application/vnd.google.protobuf' &&
      /alarm\.proto$/i.test(ProtoMessage)
    ) {
      Alarms.push(Id);
    }
  }
  return Params.size ? { Params, Alarms } : null;
}

// Minimal protobuf reader: varint (wire type 0) and length-delimited (2) are
// all alarm.proto / error.proto use. Fixed 64 / 32-bit fields (1 / 5) are
// skipped so a field added by later firmware cannot hide the ones after it;
// the deprecated group types (3 / 4) or a truncated field end the message.
type ProtoField = { Field: number; Int?: number; Bytes?: Buffer };

function ReadVarint(Data: Buffer, Pos: number): { Value: number; Pos: number } | null {
  let Value = 0;
  let Multiplier = 1;
  for (let I = 0; I < 10 && Pos < Data.length; I++) {
    const Byte = Data[Pos++] as number;
    Value += (Byte & 0x7f) * Multiplier;
    Multiplier *= 128;
    if (!(Byte & 0x80)) return { Value, Pos };
  }
  return null;
}

function ReadFields(Data: Buffer): ProtoField[] {
  const Out: ProtoField[] = [];
  let Pos = 0;
  while (Pos < Data.length) {
    const Tag = ReadVarint(Data, Pos);
    if (!Tag) break;
    Pos = Tag.Pos;
    const Field = Math.floor(Tag.Value / 8);
    const WireType = Tag.Value & 7;
    if (WireType === 0) {
      const V = ReadVarint(Data, Pos);
      if (!V) break;
      Pos = V.Pos;
      Out.push({ Field, Int: V.Value });
    } else if (WireType === 2) {
      const Len = ReadVarint(Data, Pos);
      if (!Len || Len.Pos + Len.Value > Data.length) break;
      Out.push({ Field, Bytes: Data.subarray(Len.Pos, Len.Pos + Len.Value) });
      Pos = Len.Pos + Len.Value;
    } else if (WireType === 1 || WireType === 5) {
      const Size = WireType === 1 ? 8 : 4;
      if (Pos + Size > Data.length) break;
      Pos += Size;
    } else {
      break;
    }
  }
  return Out;
}

export interface AjaAlarm {
  Param: string;
  /** The alarm's own label (first error entry), or the parameter name. */
  Label: string;
  Active: boolean;
  /** 0 Warning, 1 Error, 2 Fatal. */
  Severity: number;
  /** Explanation entries after the label, present while active. */
  Details: string[];
  /** The value could not be decoded as an Alarm message. */
  Undecodable?: boolean;
}

/** Decode one base64 Alarm protobuf. */
export function DecodeAlarm(Param: string, Base64: string): AjaAlarm {
  const Fallback = Param.replace(/^eParamID_/, '').replace(/_/g, ' ');
  const Raw = String(Base64 || '').trim();
  if (!Raw || !/^[A-Za-z0-9+/=\s]+$/.test(Raw)) {
    return { Param, Label: Fallback, Active: false, Severity: 0, Details: [], Undecodable: true };
  }
  const Fields = ReadFields(Buffer.from(Raw, 'base64'));
  let State: number | null = null;
  let Severity = 0;
  const Texts: string[] = [];
  for (const F of Fields) {
    if (F.Field === 1 && F.Int !== undefined) State = F.Int;
    else if (F.Field === 2 && F.Int !== undefined) Severity = F.Int;
    else if (F.Field === 3 && F.Bytes) {
      let Text = '';
      let Short = '';
      for (const E of ReadFields(F.Bytes)) {
        if (E.Field === 1 && E.Bytes) Text = E.Bytes.toString('utf8');
        else if (E.Field === 2 && E.Bytes) Short = E.Bytes.toString('utf8');
      }
      Texts.push(Texts.length === 0 ? Short || Text : Text || Short);
    }
  }
  if (State === null) {
    return { Param, Label: Fallback, Active: false, Severity: 0, Details: [], Undecodable: true };
  }
  return {
    Param,
    Label: Texts[0] || Fallback,
    Active: State === 1,
    Severity: Math.max(0, Math.min(2, Severity)),
    Details: Texts.slice(1).filter(Boolean),
  };
}
