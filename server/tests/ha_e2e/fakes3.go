// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

//go:build e2e_ha

package hae2e

import (
	"bufio"
	"bytes"
	"crypto/md5"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type fakeS3Object struct {
	data        []byte
	contentType string
	etag        string
	modTime     time.Time
}

type fakeS3Multipart struct {
	bucket      string
	key         string
	contentType string
	parts       map[int][]byte
}

// fakeS3Server is a minimal stdlib S3-compatible HTTP server implementing the
// path-style operations used by Bettermost's S3FileBackend (minio-go/v7).
type fakeS3Server struct {
	srv *httptest.Server

	mu         sync.RWMutex
	buckets    map[string]map[string]*fakeS3Object
	multiparts map[string]*fakeS3Multipart
	nextUpload int
}

func newFakeS3Server(initialBuckets ...string) *fakeS3Server {
	s := &fakeS3Server{
		buckets:    make(map[string]map[string]*fakeS3Object),
		multiparts: make(map[string]*fakeS3Multipart),
	}
	for _, b := range initialBuckets {
		s.buckets[b] = make(map[string]*fakeS3Object)
	}
	s.srv = httptest.NewServer(http.HandlerFunc(s.serveHTTP))
	return s
}

func (s *fakeS3Server) Close() {
	s.srv.Close()
}

// Endpoint returns the host:port string expected by FileSettings.AmazonS3Endpoint.
func (s *fakeS3Server) Endpoint() string {
	u, err := url.Parse(s.srv.URL)
	if err != nil {
		return strings.TrimPrefix(s.srv.URL, "http://")
	}
	return u.Host
}

func (s *fakeS3Server) ObjectCount(bucket string) int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.buckets[bucket])
}

func (s *fakeS3Server) Keys(bucket string) []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	objs := s.buckets[bucket]
	keys := make([]string, 0, len(objs))
	for k := range objs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func (s *fakeS3Server) serveHTTP(w http.ResponseWriter, r *http.Request) {
	trimmed := strings.TrimPrefix(r.URL.Path, "/")
	if trimmed == "" {
		s.handleListBuckets(w)
		return
	}

	bucket, key, hasKey := strings.Cut(trimmed, "/")
	if !hasKey || key == "" {
		s.handleBucket(w, r, bucket)
		return
	}
	s.handleObject(w, r, bucket, key)
}

func (s *fakeS3Server) handleListBuckets(w http.ResponseWriter) {
	type bucketEntry struct {
		Name         string `xml:"Name"`
		CreationDate string `xml:"CreationDate"`
	}
	type listAllResult struct {
		XMLName xml.Name      `xml:"http://s3.amazonaws.com/doc/2006-03-01/ ListAllMyBucketsResult"`
		Buckets []bucketEntry `xml:"Buckets>Bucket"`
	}

	s.mu.RLock()
	res := listAllResult{}
	for name := range s.buckets {
		res.Buckets = append(res.Buckets, bucketEntry{
			Name:         name,
			CreationDate: time.Now().UTC().Format(time.RFC3339),
		})
	}
	s.mu.RUnlock()

	sort.Slice(res.Buckets, func(i, j int) bool { return res.Buckets[i].Name < res.Buckets[j].Name })
	writeS3XML(w, http.StatusOK, res)
}

func (s *fakeS3Server) handleBucket(w http.ResponseWriter, r *http.Request, bucket string) {
	q := r.URL.Query()

	switch r.Method {
	case http.MethodPut:
		s.mu.Lock()
		if _, ok := s.buckets[bucket]; !ok {
			s.buckets[bucket] = make(map[string]*fakeS3Object)
		}
		s.mu.Unlock()
		w.WriteHeader(http.StatusOK)

	case http.MethodHead:
		s.mu.RLock()
		_, ok := s.buckets[bucket]
		s.mu.RUnlock()
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)

	case http.MethodGet:
		s.mu.RLock()
		objs, ok := s.buckets[bucket]
		if !ok {
			s.mu.RUnlock()
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "bucket does not exist")
			return
		}

		if q.Has("location") {
			s.mu.RUnlock()
			type locationResult struct {
				XMLName xml.Name `xml:"http://s3.amazonaws.com/doc/2006-03-01/ LocationConstraint"`
				Region  string   `xml:",chardata"`
			}
			writeS3XML(w, http.StatusOK, locationResult{Region: "us-east-1"})
			return
		}

		prefix := q.Get("prefix")
		delimiter := q.Get("delimiter")
		listV2 := q.Get("list-type") == "2"

		var keys []string
		for k := range objs {
			if strings.HasPrefix(k, prefix) {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)

		type contentItem struct {
			Key          string `xml:"Key"`
			LastModified string `xml:"LastModified"`
			ETag         string `xml:"ETag"`
			Size         int64  `xml:"Size"`
			StorageClass string `xml:"StorageClass"`
		}
		type commonPrefix struct {
			Prefix string `xml:"Prefix"`
		}
		type listBucketResult struct {
			XMLName        xml.Name       `xml:"http://s3.amazonaws.com/doc/2006-03-01/ ListBucketResult"`
			Name           string         `xml:"Name"`
			Prefix         string         `xml:"Prefix"`
			Delimiter      string         `xml:"Delimiter,omitempty"`
			MaxKeys        int            `xml:"MaxKeys"`
			KeyCount       int            `xml:"KeyCount,omitempty"`
			IsTruncated    bool           `xml:"IsTruncated"`
			Contents       []contentItem  `xml:"Contents"`
			CommonPrefixes []commonPrefix `xml:"CommonPrefixes"`
		}

		res := listBucketResult{
			Name:        bucket,
			Prefix:      prefix,
			Delimiter:   delimiter,
			MaxKeys:     1000,
			IsTruncated: false,
		}
		seenPrefix := make(map[string]struct{})
		for _, k := range keys {
			if delimiter != "" {
				rest := strings.TrimPrefix(k, prefix)
				if idx := strings.Index(rest, delimiter); idx >= 0 {
					cp := prefix + rest[:idx+len(delimiter)]
					if _, dup := seenPrefix[cp]; !dup {
						seenPrefix[cp] = struct{}{}
						res.CommonPrefixes = append(res.CommonPrefixes, commonPrefix{Prefix: cp})
					}
					continue
				}
			}
			obj := objs[k]
			res.Contents = append(res.Contents, contentItem{
				Key:          k,
				LastModified: obj.modTime.UTC().Format(time.RFC3339),
				ETag:         obj.etag,
				Size:         int64(len(obj.data)),
				StorageClass: "STANDARD",
			})
		}
		if listV2 {
			res.KeyCount = len(res.Contents) + len(res.CommonPrefixes)
		}
		s.mu.RUnlock()
		writeS3XML(w, http.StatusOK, res)

	case http.MethodPost:
		if q.Has("delete") {
			s.handleMultiDelete(w, r, bucket)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (s *fakeS3Server) handleMultiDelete(w http.ResponseWriter, r *http.Request, bucket string) {
	type deleteObj struct {
		Key string `xml:"Key"`
	}
	type deleteReq struct {
		Objects []deleteObj `xml:"Object"`
	}
	type deleteResult struct {
		XMLName xml.Name    `xml:"http://s3.amazonaws.com/doc/2006-03-01/ DeleteResult"`
		Deleted []deleteObj `xml:"Deleted"`
	}

	var req deleteReq
	if err := xml.NewDecoder(r.Body).Decode(&req); err != nil {
		writeS3Error(w, http.StatusBadRequest, "MalformedXML", err.Error())
		return
	}

	s.mu.Lock()
	objs, ok := s.buckets[bucket]
	if !ok {
		s.mu.Unlock()
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "bucket does not exist")
		return
	}
	res := deleteResult{}
	for _, o := range req.Objects {
		delete(objs, o.Key)
		res.Deleted = append(res.Deleted, o)
	}
	s.mu.Unlock()
	writeS3XML(w, http.StatusOK, res)
}

func (s *fakeS3Server) handleObject(w http.ResponseWriter, r *http.Request, bucket, key string) {
	q := r.URL.Query()

	switch r.Method {
	case http.MethodPost:
		if q.Has("uploads") {
			s.handleInitMultipart(w, r, bucket, key)
			return
		}
		if uploadID := q.Get("uploadId"); uploadID != "" {
			s.handleCompleteMultipart(w, r, bucket, key, uploadID)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)

	case http.MethodPut:
		if uploadID := q.Get("uploadId"); uploadID != "" {
			s.handleUploadPart(w, r, uploadID, q.Get("partNumber"))
			return
		}
		if copySrc := r.Header.Get("X-Amz-Copy-Source"); copySrc != "" {
			s.handleCopyObject(w, bucket, key, copySrc)
			return
		}
		s.handlePutObject(w, r, bucket, key)

	case http.MethodGet, http.MethodHead:
		s.mu.RLock()
		objs, ok := s.buckets[bucket]
		if !ok {
			s.mu.RUnlock()
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "bucket does not exist")
			return
		}
		obj, exists := objs[key]
		s.mu.RUnlock()
		if !exists {
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			writeS3Error(w, http.StatusNotFound, "NoSuchKey", "key does not exist")
			return
		}

		w.Header().Set("ETag", obj.etag)
		w.Header().Set("Content-Type", obj.contentType)
		if r.Method == http.MethodHead {
			w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
			w.Header().Set("Last-Modified", obj.modTime.UTC().Format(http.TimeFormat))
			w.WriteHeader(http.StatusOK)
			return
		}
		http.ServeContent(w, r, key, obj.modTime, bytes.NewReader(obj.data))

	case http.MethodDelete:
		if uploadID := q.Get("uploadId"); uploadID != "" {
			s.mu.Lock()
			delete(s.multiparts, uploadID)
			s.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		s.mu.Lock()
		if objs, ok := s.buckets[bucket]; ok {
			delete(objs, key)
		}
		s.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)

	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (s *fakeS3Server) handlePutObject(w http.ResponseWriter, r *http.Request, bucket, key string) {
	body, err := readS3Body(r)
	if err != nil {
		writeS3Error(w, http.StatusInternalServerError, "InternalError", err.Error())
		return
	}
	ct := r.Header.Get("Content-Type")
	if ct == "" {
		ct = "application/octet-stream"
	}
	etag := computeETag(body)

	s.mu.Lock()
	objs, ok := s.buckets[bucket]
	if !ok {
		s.mu.Unlock()
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "bucket does not exist")
		return
	}
	objs[key] = &fakeS3Object{
		data:        body,
		contentType: ct,
		etag:        etag,
		modTime:     time.Now().UTC(),
	}
	s.mu.Unlock()

	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
}

func (s *fakeS3Server) handleCopyObject(w http.ResponseWriter, dstBucket, dstKey, copySrc string) {
	decoded, err := url.PathUnescape(strings.TrimPrefix(copySrc, "/"))
	if err != nil {
		writeS3Error(w, http.StatusBadRequest, "InvalidArgument", err.Error())
		return
	}
	srcBucket, srcKey, ok := strings.Cut(decoded, "/")
	if !ok {
		writeS3Error(w, http.StatusBadRequest, "InvalidArgument", "invalid copy source")
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	srcObjs, ok := s.buckets[srcBucket]
	if !ok {
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "source bucket not found")
		return
	}
	srcObj, ok := srcObjs[srcKey]
	if !ok {
		writeS3Error(w, http.StatusNotFound, "NoSuchKey", "source key not found")
		return
	}
	dstObjs, ok := s.buckets[dstBucket]
	if !ok {
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "destination bucket not found")
		return
	}
	cp := append([]byte(nil), srcObj.data...)
	now := time.Now().UTC()
	dstObjs[dstKey] = &fakeS3Object{
		data:        cp,
		contentType: srcObj.contentType,
		etag:        srcObj.etag,
		modTime:     now,
	}

	type copyResult struct {
		XMLName      xml.Name `xml:"http://s3.amazonaws.com/doc/2006-03-01/ CopyObjectResult"`
		LastModified string   `xml:"LastModified"`
		ETag         string   `xml:"ETag"`
	}
	writeS3XML(w, http.StatusOK, copyResult{
		LastModified: now.Format(time.RFC3339),
		ETag:         srcObj.etag,
	})
}

func (s *fakeS3Server) handleInitMultipart(w http.ResponseWriter, r *http.Request, bucket, key string) {
	s.mu.Lock()
	if _, ok := s.buckets[bucket]; !ok {
		s.mu.Unlock()
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "bucket does not exist")
		return
	}
	s.nextUpload++
	uploadID := fmt.Sprintf("upload-%d", s.nextUpload)
	ct := r.Header.Get("Content-Type")
	if ct == "" {
		ct = "application/octet-stream"
	}
	s.multiparts[uploadID] = &fakeS3Multipart{
		bucket:      bucket,
		key:         key,
		contentType: ct,
		parts:       make(map[int][]byte),
	}
	s.mu.Unlock()

	type initResult struct {
		XMLName  xml.Name `xml:"http://s3.amazonaws.com/doc/2006-03-01/ InitiateMultipartUploadResult"`
		Bucket   string   `xml:"Bucket"`
		Key      string   `xml:"Key"`
		UploadID string   `xml:"UploadId"`
	}
	writeS3XML(w, http.StatusOK, initResult{Bucket: bucket, Key: key, UploadID: uploadID})
}

func (s *fakeS3Server) handleUploadPart(w http.ResponseWriter, r *http.Request, uploadID, partNumStr string) {
	partNum, err := strconv.Atoi(partNumStr)
	if err != nil || partNum <= 0 {
		writeS3Error(w, http.StatusBadRequest, "InvalidArgument", "invalid partNumber")
		return
	}
	body, err := readS3Body(r)
	if err != nil {
		writeS3Error(w, http.StatusInternalServerError, "InternalError", err.Error())
		return
	}
	etag := computeETag(body)

	s.mu.Lock()
	mp, ok := s.multiparts[uploadID]
	if !ok {
		s.mu.Unlock()
		writeS3Error(w, http.StatusNotFound, "NoSuchUpload", "upload not found")
		return
	}
	mp.parts[partNum] = body
	s.mu.Unlock()

	w.Header().Set("ETag", etag)
	w.WriteHeader(http.StatusOK)
}

func (s *fakeS3Server) handleCompleteMultipart(w http.ResponseWriter, r *http.Request, bucket, key, uploadID string) {
	type partRef struct {
		PartNumber int `xml:"PartNumber"`
	}
	type completeReq struct {
		Parts []partRef `xml:"Part"`
	}
	var req completeReq
	if err := xml.NewDecoder(r.Body).Decode(&req); err != nil {
		writeS3Error(w, http.StatusBadRequest, "MalformedXML", err.Error())
		return
	}

	s.mu.Lock()
	mp, ok := s.multiparts[uploadID]
	if !ok {
		s.mu.Unlock()
		writeS3Error(w, http.StatusNotFound, "NoSuchUpload", "upload not found")
		return
	}
	objs, ok := s.buckets[bucket]
	if !ok {
		s.mu.Unlock()
		writeS3Error(w, http.StatusNotFound, "NoSuchBucket", "bucket does not exist")
		return
	}

	var buf bytes.Buffer
	sort.Slice(req.Parts, func(i, j int) bool { return req.Parts[i].PartNumber < req.Parts[j].PartNumber })
	for _, p := range req.Parts {
		data, exists := mp.parts[p.PartNumber]
		if !exists {
			s.mu.Unlock()
			writeS3Error(w, http.StatusBadRequest, "InvalidPart", fmt.Sprintf("missing part %d", p.PartNumber))
			return
		}
		buf.Write(data)
	}
	full := buf.Bytes()
	etag := computeETag(full)
	objs[key] = &fakeS3Object{
		data:        full,
		contentType: mp.contentType,
		etag:        etag,
		modTime:     time.Now().UTC(),
	}
	delete(s.multiparts, uploadID)
	s.mu.Unlock()

	type completeResult struct {
		XMLName  xml.Name `xml:"http://s3.amazonaws.com/doc/2006-03-01/ CompleteMultipartUploadResult"`
		Location string   `xml:"Location"`
		Bucket   string   `xml:"Bucket"`
		Key      string   `xml:"Key"`
		ETag     string   `xml:"ETag"`
	}
	writeS3XML(w, http.StatusOK, completeResult{
		Location: fmt.Sprintf("%s/%s/%s", s.srv.URL, bucket, key),
		Bucket:   bucket,
		Key:      key,
		ETag:     etag,
	})
}

func readS3Body(r *http.Request) ([]byte, error) {
	shaHdr := r.Header.Get("X-Amz-Content-Sha256")
	encHdr := r.Header.Get("Content-Encoding")
	if !strings.HasPrefix(shaHdr, "STREAMING-") && !strings.Contains(encHdr, "aws-chunked") {
		return io.ReadAll(r.Body)
	}

	br := bufio.NewReader(r.Body)
	var out bytes.Buffer
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			if err == io.EOF && line == "" {
				break
			}
			return nil, fmt.Errorf("read aws-chunked header: %w", err)
		}
		line = strings.TrimRight(line, "\r\n")
		sizeHex, _, _ := strings.Cut(line, ";")
		chunkSize, err := strconv.ParseInt(strings.TrimSpace(sizeHex), 16, 64)
		if err != nil {
			return nil, fmt.Errorf("parse aws-chunked size %q: %w", sizeHex, err)
		}
		if chunkSize == 0 {
			break
		}
		if _, err := io.CopyN(&out, br, chunkSize); err != nil {
			return nil, fmt.Errorf("read aws-chunked payload: %w", err)
		}
		// Consume trailing CRLF after chunk payload.
		if _, err := br.ReadString('\n'); err != nil && err != io.EOF {
			return nil, fmt.Errorf("read aws-chunked separator: %w", err)
		}
	}
	return out.Bytes(), nil
}

func computeETag(data []byte) string {
	sum := md5.Sum(data)
	return `"` + hex.EncodeToString(sum[:]) + `"`
}

func writeS3XML(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(xml.Header))
	_ = xml.NewEncoder(w).Encode(v)
}

func writeS3Error(w http.ResponseWriter, status int, code, message string) {
	type errResp struct {
		XMLName xml.Name `xml:"Error"`
		Code    string   `xml:"Code"`
		Message string   `xml:"Message"`
	}
	writeS3XML(w, status, errResp{Code: code, Message: message})
}
